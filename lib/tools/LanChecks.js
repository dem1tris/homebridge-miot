const fs = require('fs');
const path = require('path');
const DevTypes = require('../constants/DevTypes');
const MiioSubscription = require('../protocol/miio/MiioSubscription');

const MODULES_DIR = path.join(__dirname, '../modules');
const MAX_TEST_PROPERTIES = 5;

// The device test behind `miot test` and the Device test in the Homebridge UI, and the
// probe used by `miot subscribe`. Everything takes a MiioProtocol-like object, so it can
// run against a stub in the tests.

// Sends the identity probe and resolves with the parsed reply, or null without an answer.
function probe(protocol, ip, virtualDid, timeoutMs = 5000) {
  return new Promise(resolve => {
    const onProbe = (address, buffer) => {
      if (address !== ip) return;
      const reply = MiioSubscription.parseProbeReply(buffer);
      if (reply) finish(reply);
    };
    const finish = reply => {
      clearTimeout(timer);
      protocol.removeListener('probe', onProbe);
      resolve(reply);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    protocol.on('probe', onProbe);
    Promise.resolve(protocol._socketSend(MiioSubscription.buildIdentityProbe(virtualDid), ip)).catch(() => {});
  });
}

// The readable properties to test local MIoT with, as get_properties params.
// Without a spec, fall back to 2.1, which is the main property on most devices.
function testProperties(spec, did) {
  const readable = Object.values((spec && spec.properties) || {})
    .filter(prop => Array.isArray(prop.access) && prop.access.includes('read'))
    .slice(0, MAX_TEST_PROPERTIES);
  const props = readable.length ? readable : [{ siid: 2, piid: 1 }];
  // without a known did leave it out, devices answer get_properties without it as well
  const hasDid = did !== undefined && did !== null && did !== '';
  return props.map(prop => (hasDid ? { did: String(did), siid: prop.siid, piid: prop.piid } : { siid: prop.siid, piid: prop.piid }));
}

// Same two replies as MiotConnection handles during local polling.
function unknownMethod(reply) {
  return reply?.code === -32601 || String(typeof reply === 'string' ? reply : reply?.message).includes('unknown_method');
}

// Reads properties over LAN, one per request, until one answers with a value. One per
// request because some devices silently drop larger requests (zhimi.airp.cpa4 handles
// at most 3 properties per request). Result status:
//  'ok'          - a property was read
//  'prop-errors' - the device answered, but every property returned an error code
//  'no-miot'     - the device does not know get_properties (an older miIO-only device)
//  'failed'      - no usable answer (timeout, or an error like -9999 user ack timeout)
async function checkLocalMiot(protocol, ip, params, { retries = 1, timeout = 5000 } = {}) {
  const codes = [];
  for (const param of params) {
    let response;
    try {
      response = await protocol.send(ip, 'get_properties', [param], { retries, timeout });
    } catch (err) {
      const code = err && err.code;
      const message = (err && err.message) || JSON.stringify(err);
      if (code === -32601 || /method not found/i.test(message)) {
        return { status: 'no-miot', detail: message, unknownMethod: unknownMethod(err) };
      }
      return { status: 'failed', unknownMethod: unknownMethod(err), detail: `${message}${code !== undefined ? ` (code ${code})` : ''}` };
    }
    const value = Array.isArray(response) ? response[0] : null;
    if (!value) {
      return { status: 'failed', unknownMethod: unknownMethod(response), detail: `unexpected response ${JSON.stringify(response)}` };
    }
    if (value.code === 0) {
      return { status: 'ok', value };
    }
    codes.push(value.code);
  }
  return { status: 'prop-errors', detail: `property error code(s) ${[...new Set(codes)].join(', ')}` };
}

// A device class can specify a read-only miIO status check for the LAN test.
async function checkLocalMiio(protocol, ip, { method, params = [], valid, fallback }, { retries = 1, timeout = 5000 }) {
  try {
    const reply = await protocol.send(ip, method, params, { retries, timeout });
    if (valid(reply)) return { status: 'ok', method, detail: `Read the device status over local miIO with ${method}.` };
    if (fallback && unknownMethod(reply)) return null;
    return { status: 'miio-failed', method, detail: `${method} returned an invalid response.` };
  } catch (err) {
    if (fallback && unknownMethod(err)) return null;
    return { status: 'miio-failed', method, detail: `${method} failed: ${err?.message || err}` };
  }
}

// Probes for LAN push support and, if advertised, subscribes and unsubscribes right away.
// Result status: 'no-answer', 'unsupported', 'refused', 'timeout' or 'supported'.
async function checkLanSubscribe(protocol, ip, { virtualDid = MiioSubscription.randomVirtualDid(), probeTimeoutMs = 5000, probeAttempts = 2 } = {}) {
  // UDP: a single lost packet should not decide the result
  let reply = null;
  for (let attempt = 0; attempt < probeAttempts && !reply; attempt++) {
    reply = await probe(protocol, ip, virtualDid, probeTimeoutMs);
  }
  if (!reply) return { status: 'no-answer' };
  if (!reply.subscription || !reply.subscription.wildcard) {
    return { status: 'unsupported', detail: reply.subscription ? 'no wildcard subscription' : 'no subscription in the probe reply' };
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const params = MiioSubscription.subscribeParams(virtualDid, timestamp);
  try {
    const result = await protocol.send(ip, 'miIO.sub', params, { retries: 1, timeout: 5000 });
    if (!result || result.code !== 0) {
      return { status: 'refused', detail: `response ${JSON.stringify(result)}` };
    }
  } catch (err) {
    if (err && err.code === 'timeout') return { status: 'timeout' };
    return { status: 'refused', detail: `${(err && err.message) || JSON.stringify(err)}${err && err.code !== undefined ? ` (code ${err.code})` : ''}` };
  }
  try {
    await protocol.send(ip, 'miIO.unsub', params, { retries: 1, timeout: 5000 });
  } catch (err) {
    // the subscription expires on its own, nothing else to do
  }
  return { status: 'supported' };
}

// The bundled device class for a model, and whether it forces MiCloud.
// Returns null when the plugin has no dedicated class for the model.
function findBundledDeviceClass(model, modulesDir = MODULES_DIR) {
  if (!model) return null;
  for (const devModule of fs.readdirSync(modulesDir)) {
    const file = path.join(modulesDir, devModule, 'devices', `${model}.js`);
    if (!fs.existsSync(file)) continue;
    const deviceClass = require(file);
    const requiresMiCloud = typeof deviceClass.prototype.requiresMiCloud === 'function' && deviceClass.prototype.requiresMiCloud() === true;
    const bundled = { module: devModule, requiresMiCloud };
    if (deviceClass.localStatus) bundled.localStatus = deviceClass.localStatus;
    return bundled;
  }
  return null;
}

// With no model-specific class, DeviceFactory identifies the module from the spec.
function localStatusFromSpec(spec) {
  const type = DevTypes.identifyDeviceBySpecType(spec?.type?.split(':')[3]) || DevTypes.identifyDeviceBySpecType(spec?.description);
  if (!type) return;
  const file = path.join(MODULES_DIR, type.toLowerCase(), `${type}Device.js`);
  if (fs.existsSync(file)) return require(file).localStatus;
}

// Connects to the device and runs all checks. Config option names in the texts are marked with
// backticks (`localSubscribe`), so the CLI and the Homebridge UI can highlight them.
// Returns { connected, info, miot, propertyChunkSize, steps }, where
// miot is the local status result (see checkLocalMiot, 'miio-failed', or null without a connection) and
// steps is a list of { check, level, text } with level success, error, warn or info, ready to
// print (CLI) or to show (Homebridge UI).
async function runDeviceTest(protocol, ip, token, { model, retries, timeout, fetchSpec } = {}) {
  const steps = [];
  const step = (check, level, text) => steps.push({ check, level, text });

  let info;
  try {
    protocol.updateDevice(ip, { token });
    await protocol.handshake(ip);
    info = await protocol.getInfo(ip, { retries: retries === undefined ? 3 : retries, timeout: timeout || 5000 });
    model = model || info.model;
    step('connection', 'success', `Connected to ${model} at ${ip}. Token and ip are correct.`);
  } catch (err) {
    step('connection', 'error', `Could not connect to the device at ${ip}: ${(err && err.message) || err}. Make sure the ip and token are correct.`);
    return { connected: false, info: null, miot: null, steps };
  }

  const bundled = findBundledDeviceClass(model);

  let spec = null;
  if (fetchSpec && (!bundled?.localStatus || bundled.localStatus.fallback)) {
    try {
      spec = await fetchSpec(model);
    } catch (err) {
      step('miot', 'warn', `Could not load the device spec, only reading property 2.1: ${err.message}`);
    }
  }
  // Some devices (e.g. zhimi.airp.cpa4) leave the did out of miIO.info; the handshake header always has it,
  // which is also where the plugin takes it from.
  const handshakeDid = typeof protocol.getDevice === 'function' ? protocol.getDevice(ip).did : undefined;
  const did = info.did || handshakeDid;
  const statusCheck = bundled ? bundled.localStatus : localStatusFromSpec(spec);
  let result;
  if (!statusCheck || statusCheck.fallback) {
    result = await checkLocalMiot(protocol, ip, testProperties(spec, did), { retries, timeout });
  }
  if (statusCheck && (!result || result.unknownMethod)) {
    // When the fallback method is also unknown, keep the original MIoT diagnosis.
    result = await checkLocalMiio(protocol, ip, statusCheck, { retries, timeout }) || result;
  }

  const mayNeedCloud = result.status === 'failed' || result.status === 'prop-errors';
  if (result.method) {
    step('miot', result.status === 'ok' ? 'success' : 'error', result.detail);
    if (bundled?.requiresMiCloud) {
      step('miot', 'info', `The plugin uses MiCloud by default for ${model}. This check only tests status reads.`);
    }
  } else if (result.status === 'ok') {
    step('miot', 'success', `Local MIoT works: read property ${result.value.siid}.${result.value.piid} over LAN (value ${JSON.stringify(result.value.value)}).`);
    if (bundled?.requiresMiCloud) {
      step('miot', 'warn', `homebridge-miot marks ${model} as MiCloud only, but local MIoT works for this device. Please report this in an issue so the device class can be updated.`);
    }
  } else {
    if (result.status === 'no-miot') {
      step('miot', 'error', `The device does not support MIoT (${result.detail}). It is probably an older miIO device, which homebridge-miot does not support.`);
    } else {
      step('miot', 'error', `Local MIoT does not work: ${result.detail}. The device can probably only be controlled through MiCloud.`);
    }
    if (bundled?.requiresMiCloud) {
      step('miot', 'info', `homebridge-miot already marks ${model} as MiCloud only and uses MiCloud for it automatically. Add your MiCloud credentials to the device config.`);
    } else if (mayNeedCloud) {
      step('miot', 'info', 'To use the device with homebridge-miot, add your MiCloud credentials to the device config and set `forceMiCloud`.');
    }
  }

  // LAN push updates
  const sub = await checkLanSubscribe(protocol, ip);
  const usesMiCloud = mayNeedCloud || bundled?.requiresMiCloud;
  if (sub.status === 'supported' && usesMiCloud) {
    step('subscribe', 'info', 'The device accepts LAN push subscriptions, but homebridge-miot connects to it through MiCloud, so `localSubscribe` would have no effect.');
  } else if (sub.status === 'supported') {
    step('subscribe', 'success', 'LAN push updates are supported: the device accepted the subscription (removed again right away). You can enable `localSubscribe` for this device.');
  } else if (sub.status === 'no-answer') {
    step('subscribe', 'warn', 'The device did not answer the identity probe, so LAN push support is unknown. Try again.');
  } else if (sub.status === 'timeout') {
    step('subscribe', 'warn', 'The subscription request timed out, so LAN push support is unknown. Try again.');
  } else if (sub.status === 'refused') {
    step('subscribe', 'info', `LAN push updates are not supported: the device refused the subscription (${sub.detail}). Polling works as usual.`);
  } else {
    step('subscribe', 'info', `LAN push updates are not supported (${sub.detail}). Polling works as usual.`);
  }

  return { connected: true, info, miot: result.status, propertyChunkSize: statusCheck?.propertyChunkSize, steps };
}

module.exports = { probe, testProperties, checkLocalMiot, checkLanSubscribe, findBundledDeviceClass, runDeviceTest };
