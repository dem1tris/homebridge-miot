const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { promisify } = require('node:util');
const MiCloud = require('../lib/protocol/micloud/MiCloud.js');
const MiotDevice = require('../lib/protocol/MiotDevice.js');
const Errors = require('../lib/utils/Errors.js');

const hap = require('hap-nodejs');
const { IdentifierCache } = require('hap-nodejs/dist/lib/model/IdentifierCache');
const C = hap.Characteristic;
const { Active, RotationSpeed, RelativeHumidityHumidifierThreshold } = C;
const unavailable = code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
const logger = { info() {}, warn() {}, debug() {}, deepDebug() {}, error(error) { throw error; } };
const presets = [30, 40, 50, 60, 70, 80];

const sliderConfig = { fanLevelControl: true, fanLevelSlider: true };

async function setup({ model = 'zhimi.humidifier.cb1', synced = true, config = sliderConfig } = {}) {
  const Device = require('../lib/modules/humidifier/devices/' + model + '.js');
  const miot = new MiotDevice('192.0.2.1', 'test-token', 'id', model, 'Test', logger);
  const device = new Device(miot, 'Test', logger);
  await device.initDevice();
  miot.isConnected = () => true;
  if (synced) {
    device.onProp().updateInternalValue(false);
    device.fanLevelProp()?.updateInternalValue(1);
  }

  const writes = [], codes = [];
  const status = { power: 'off', mode: 'silent', depth: 15, humidity: 46, temperature: 21, buzzer: 'off', child_lock: 'off', limit_hum: 50 };
  miot.connection.setMiotProperties = async ([{ piid, value }]) => {
    writes.push([piid, value]);
    await nextTurn();
    return [{ code: codes.shift() ?? 0 }];
  };

  miot.connection.miioProtocol.send = async (ip, method, params) => {
    if (method === 'get_prop') return params.filter(key => key in status).map(key => status[key]);
    writes.push([method, params[0]]);
    return [codes.shift() ? 'error' : 'ok'];
  };

  device.initDeviceAccessory(hap.uuid.generate(model), config, { hap, platformAccessory: hap.Accessory }, {});
  miot.connection.localConnected = true;
  const wrapper = device.getAccessoryWrapper();
  const accessory = wrapper.getAccessory();
  const main = accessory.getService(hap.Service.HumidifierDehumidifier);
  const fan = accessory.getService(hap.Service.Fanv2);
  return {
    miot, device, writes, codes, status, wrapper, accessory, main, fan,
    power: main.getCharacteristic(Active),
    mode: main.getCharacteristic(C.TargetHumidifierDehumidifierState),
    builtIn: main.testCharacteristic(RotationSpeed) && main.getCharacteristic(RotationSpeed),
    speed: fan?.getCharacteristic(RotationSpeed)
  };
}

test('standard humidifiers expose supported controls and report failed commands', async () => {
  for (const model of ['zhimi.humidifier.ca1', 'zhimi.humidifier.ca4', 'deerma.humidifier.jsq1']) {
    const { device, miot, codes, writes, main, fan, power, mode } = await setup({ model });
    const current = main.getCharacteristic(C.CurrentHumidifierDehumidifierState);
    assert.equal(fan, undefined);
    await Promise.all([power.handleSetRequest(0), mode.handleSetRequest(1)]);
    assert.equal(await current.handleGetRequest(), C.CurrentHumidifierDehumidifierState.INACTIVE);
    codes.push(-1);
    await assert.rejects(power.handleSetRequest(1), unavailable);
    await mode.handleSetRequest(1);
    assert.equal(await current.handleGetRequest(), C.CurrentHumidifierDehumidifierState.HUMIDIFYING);

    assert.equal(main.testCharacteristic(RelativeHumidityHumidifierThreshold), model !== 'zhimi.humidifier.ca1');
    if (!device.supportsTargetHumidity()) continue;
    const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
    await assert.rejects(limit.handleGetRequest(), unavailable);
    device.targetHumidityProp().updateInternalValue('54');
    writes.length = 0;
    await limit.handleSetRequest(54);
    assert.deepEqual(writes, []);
    codes.push(-1);
    await assert.rejects(limit.handleSetRequest(46), unavailable);
    assert.equal(await limit.handleGetRequest(), 54);
    await limit.handleSetRequest(47);
    assert.equal(await limit.handleGetRequest(), 47);
    miot.isConnected = () => false;
    await assert.rejects(limit.handleGetRequest(), unavailable);
  }
});

test('CB1 does not mistake initial or invalid readings for Off or Auto', async () => {
  const { device, writes, power, fan, speed, builtIn, wrapper } = await setup({ synced: false });
  wrapper.updateAccessoryStatus();
  for (const ch of [power, fan.getCharacteristic(Active), builtIn, speed]) {
    assert.equal(ch.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await assert.rejects(ch.handleGetRequest(), unavailable);
  }
  await power.handleSetRequest(0);
  assert.equal(await speed.handleGetRequest(), 0);
  await speed.handleSetRequest(25);
  assert.deepEqual(writes, [['set_power', 'off'], ['set_power', 'on'], ['set_mode', 'auto']]);
  for (const invalid of [null, 4, '1']) {
    device.fanLevelProp().updateInternalValue(invalid);
    await assert.rejects(builtIn.handleGetRequest(), unavailable);
    await assert.rejects(speed.handleGetRequest(), unavailable);
  }
});

test('CB1 reads one local miIO packet for both HomeKit services and the sensors', async () => {
  const { miot, device, main, power, speed, builtIn } = await setup({ synced: false });
  const calls = [];
  miot.connection.miioProtocol.send = async (ip, method, params) => {
    calls.push([method, params]);
    return ['on', 'silent', 15, 66, 21.3, 'off', 'on', 50];
  };
  assert.equal(miot.shouldUseMiCloud(), false);
  await miot.pollProperties();
  const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
  const readings = [power, builtIn, speed, main.getCharacteristic(C.CurrentRelativeHumidity), limit];
  assert.deepEqual(await Promise.all(readings.map(ch => ch.handleGetRequest())), [1, 25, 50, 66, 50]);
  assert.equal(device.getWaterLevel(), 15);
  assert.equal(device.alarmProp().getValue(), false);
  assert.equal(device.physicalControlsLockedProp().getValue(), true);
  assert.deepEqual(calls, [['get_prop', ['power', 'mode', 'depth', 'humidity', 'temperature', 'buzzer', 'child_lock', 'limit_hum']]]);
});

test('CB1 reports water as a percentage and treats a detached tank as empty', async () => {
  const { miot, main, status } = await setup();
  const water = main.getCharacteristic(C.WaterLevel);
  for (const [depth, percent] of [[60, 50], [120, 100], [125, 100], [127, 0]]) {
    status.depth = depth;
    await miot.pollProperties();
    assert.equal(await water.handleGetRequest(), percent);
  }
});

test('CB1 supports one property per request on older firmware', async () => {
  const { miot, main, status } = await setup();
  miot.setAllPropRequestChunkSize(1);
  let calls = 0;
  miot.connection.miioProtocol.send = async (ip, method, params) => {
    assert.equal(method, 'get_prop');
    assert.equal(params.length, 1);
    calls++;
    return [status[params[0]]];
  };
  await miot.pollProperties();
  assert.equal(calls, 8);
  assert.equal(await main.getCharacteristic(RelativeHumidityHumidifierThreshold).handleGetRequest(), 50);
});

test('CB1 reports No Response after a failed poll and recovers with a fresh packet', async () => {
  const { miot, main, power, speed, writes, status } = await setup({ synced: false });
  const readings = [power, speed, main.getCharacteristic(C.CurrentRelativeHumidity), main.getCharacteristic(RelativeHumidityHumidifierThreshold)];
  status.power = 'on';
  await miot.pollProperties();
  assert.equal(await power.handleGetRequest(), 1);
  const send = miot.connection.miioProtocol.send;
  miot.connection.miioProtocol.send = async () => { throw new Error('Call to device timed out'); };
  await assert.rejects(miot.pollProperties(), /timed out/);
  miot.connection.miioProtocol.send = send;
  for (const ch of readings) {
    assert.equal(ch.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await assert.rejects(ch.handleGetRequest(), unavailable);
  }
  await assert.rejects(power.handleSetRequest(0), unavailable);
  assert.deepEqual(writes, []);

  status.power = 'off';
  status.humidity = 52;
  status.limit_hum = 60;
  await miot.pollProperties();
  assert.deepEqual(await Promise.all(readings.map(ch => ch.handleGetRequest())), [0, 0, 52, 60]);
});

test('CB1 respects forceMiCloud and reads the device instead of cached MIoT values', async () => {
  const { miot, power, writes } = await setup({ synced: false });
  const cloud = new MiCloud(logger);
  miot.setMiCloudConfig({ device: { forceMiCloud: true } });
  miot.connection.miCloud = cloud;
  cloud.isLoggedIn = () => true;
  cloud.request = async (path, body) => {
    assert.equal(path, '/home/rpc/id');
    assert.equal(body.method, 'get_prop');
    return { code: 0, result: ['on', 'medium', 15, 46, 21, 'off', 'off', 50] };
  };
  await miot.pollProperties();
  assert.equal(await power.handleGetRequest(), 1);
  await power.handleSetRequest(0);
  assert.deepEqual(writes, [[1, false]]);
  cloud.request = async () => ({ code: -2, message: 'device offline' });
  await assert.rejects(miot.pollProperties(), Errors.DeviceNotOnline);
  await assert.rejects(power.handleGetRequest(), unavailable);
});

test('CB1 writes its switches with miIO and rejects unacknowledged values', async () => {
  const { device, writes, codes } = await setup();
  await device.setChildLock(true);
  await device.setBuzzerEnabled(true);
  assert.deepEqual(writes, [['set_child_lock', 'on'], ['set_buzzer', 'on']]);
  codes.push(-1);
  await assert.rejects(device.writePropertyValue(device.onProp(), true));
  assert.equal(device.isOn(), false);
});

test('CB1 preserves existing fan level switches and their service IDs by default', async () => {
  const { accessory, fan } = await setup({ config: { fanLevelControl: true } });
  assert.equal(fan, undefined);
  const switches = accessory.services.filter(s => s.subtype?.startsWith('humidifierFanLevelService'));
  assert.deepEqual(switches.map(s => s.subtype), ['', '1', '2', '3'].map(id => 'humidifierFanLevelService' + id));
  assert.ok(switches.every(s => s.UUID === hap.Service.Switch.UUID));
});

test('the original CB1 switches wait for power before setting the mode', async () => {
  const { miot, accessory, writes } = await setup({ config: { fanLevelControl: true } });
  const button = accessory.getServiceById(hap.Service.Switch, 'humidifierFanLevelService2');
  const power = Promise.withResolvers();
  miot.connection.miioProtocol.send = async (ip, method, [value]) => {
    writes.push([method, value]);
    if (method === 'set_power') await power.promise;
    return ['ok'];
  };
  await button.getCharacteristic(C.On).handleSetRequest(true);
  await nextTurn();
  assert.deepEqual(writes, [['set_power', 'on']]);
  power.resolve();
  await nextTurn();
  assert.deepEqual(writes, [['set_power', 'on'], ['set_mode', 'medium']]);
});

test('CB1 can replace the optional switches with one slider and keeps the humidity sensor', async () => {
  for (const config of [{}, { fanLevelSlider: true }, { ...sliderConfig, onlyMainService: true }]) {
    const { accessory, fan } = await setup({ config });
    assert.equal(fan, undefined);
    assert.ok(!accessory.services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
  }
  const { device, writes, codes, accessory, fan, speed, wrapper } = await setup();
  assert.equal(accessory.services.filter(s => s.UUID === hap.Service.Fanv2.UUID).length, 1);
  assert.ok(!accessory.services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
  assert.ok(accessory.getService(hap.Service.HumiditySensor));
  assert.equal(speed.props.minStep, 25);
  codes.push(-1);
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  assert.deepEqual(writes, [['set_power', 'on']]);
  await speed.handleSetRequest(75);
  assert.equal(await fan.getCharacteristic(Active).handleGetRequest(), 1);
  assert.equal(device.getFanLevel(), 2);
  codes.push(-1);
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  device.fanLevelProp().updateInternalValue(3);
  wrapper.updateAccessoryStatus();
  assert.equal(speed.value, 100);
  await speed.handleSetRequest(0);
  assert.equal(device.isOn(), false);
  assert.equal(device.getFanLevel(), 3);
});

test('both CB1 sliders share one debounce and settle on the confirmed percentages', async () => {
  const { device, writes, builtIn, speed } = await setup();
  device.onProp().updateInternalValue(true);
  const events = [];
  speed.on('change', ({ reason, newValue }) => {
    if (reason === 'event') events.push(newValue);
  });
  const first = builtIn.handleSetRequest(75, {});
  await nextTurn();
  const second = speed.handleSetRequest(75, {});
  await nextTurn();
  assert.deepEqual(writes, []);
  await Promise.all([first, second, speed.handleSetRequest(25, {})]);
  await nextTurn();
  assert.deepEqual(writes, [['set_mode', 'auto']]);
  assert.deepEqual(events, []);
  assert.deepEqual([builtIn.value, speed.value], [0, 25]);
  await builtIn.handleSetRequest(100, {});
  await nextTurn();
  assert.deepEqual([builtIn.value, speed.value], [75, 100]);
});

test('HomeKit saves speed before Off in either order and reports failures independently', async () => {
  const { device, writes, codes, accessory, fan, power, mode, speed } = await setup();
  const bridge = new hap.Bridge('Test bridge', hap.uuid.generate('cb1 bridge'));
  bridge.addBridgedAccessory(accessory);
  bridge._assignIDs(new IdentifierCache('52:00:00:00:00:42'));
  const send = promisify(bridge.handleSetCharacteristics.bind(bridge));
  for (const off of [power, fan.getCharacteristic(Active)]) {
    for (const offFirst of [true, false]) {
      for (const failed of [undefined, speed, off]) {
        device.onProp().updateInternalValue(false);
        device.fanLevelProp().updateInternalValue(1);
        writes.length = 0;
        codes.push(failed === speed ? -1 : 0, failed === off ? -1 : 0);
        const entries = [[off, 0], [speed, 100], [mode, 1]];
        if (!offFirst) entries.reverse();
        const characteristics = entries.map(([ch, value]) => ({ aid: accessory.aid, iid: ch.iid, value }));
        const result = await send({}, { characteristics });
        for (const entry of result.characteristics) {
          assert.equal(entry.status, entry.iid === failed?.iid ? hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE : 0);
        }
        assert.deepEqual(writes, [['set_mode', 'high'], ['set_power', 'off']]);
        assert.equal(device.getFanLevel(), failed === speed ? 1 : 3);
        if (!failed) {
          await nextTurn();
          assert.equal(speed.value, 0);
          await power.handleSetRequest(1);
          assert.equal(await speed.handleGetRequest(), 100);
        }
      }
    }
  }
});

test('dragging the slider does not retry a bundled On that failed', async () => {
  const { fan, speed, codes, writes } = await setup();
  codes.push(-1);
  const first = speed.handleSetRequest(75);
  await assert.rejects(fan.getCharacteristic(Active).handleSetRequest(1), unavailable);
  await Promise.all([first, speed.handleSetRequest(100)]);
  assert.deepEqual(writes, [['set_power', 'on'], ['set_mode', 'high']]);
});

test('Off flushes a pending drag without waiting for the timer or turning back on', async () => {
  const { device, writes, speed, power } = await setup();
  device.onProp().updateInternalValue(true);
  const pending = speed.handleSetRequest(75);
  await nextTurn();
  await power.handleSetRequest(0);
  await pending;
  assert.deepEqual(writes, [['set_mode', 'medium'], ['set_power', 'off']]);
  assert.equal(device.isOn(), false);
});

test('CB1 rejects incomplete status and only accepts supported humidity presets', async () => {
  const { miot, device, main, power, writes, status } = await setup();
  const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
  await assert.rejects(limit.handleGetRequest(), unavailable);
  for (const invalid of [20, 45, 90, null]) await assert.rejects(device.setTargetHumidity(invalid), RangeError);
  assert.deepEqual(writes, []);
  delete status.limit_hum;
  await assert.rejects(miot.pollProperties());
  await assert.rejects(power.handleGetRequest(), unavailable);
  status.power = 'on';
  status.limit_hum = null;
  await miot.pollProperties();
  assert.equal(await power.handleGetRequest(), 1);
  await assert.rejects(limit.handleGetRequest(), unavailable);
  status.limit_hum = '70';
  await miot.pollProperties();
  assert.equal(await limit.handleGetRequest(), 70);
  device.deviceDisconnected();
  await assert.rejects(limit.handleGetRequest(), unavailable);
});

test('CB1 exposes only humidification and corrects HomeKit to the last confirmed preset', async () => {
  const { miot, device, main, mode, status, writes, codes } = await setup({ config: { onlyMainService: true } });
  assert.deepEqual([mode.props.minValue, mode.props.maxValue, mode.props.validValues], [1, 1, [1]]);
  assert.equal(main.testCharacteristic(C.RelativeHumidityDehumidifierThreshold), false);
  assert.ok(main.testCharacteristic(C.CurrentRelativeHumidity));
  const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
  assert.deepEqual([limit.props.minValue, limit.props.maxValue, limit.props.minStep], [0, 100, 10]);
  status.limit_hum = 70;
  await miot.pollProperties();
  assert.equal(await limit.handleGetRequest(), 70);
  await Promise.all(presets.map(value => limit.handleSetRequest(value)));
  assert.deepEqual(writes, presets.map(value => ['set_limit_hum', value]));
  const corrections = [];
  limit.on('change', change => {
    if (change.reason === 'event') corrections.push(change.newValue);
  });
  await nextTurn();
  for (const [request, expected] of [[0, 30], [44, 40], [45, 50], [100, 80]]) {
    await limit.handleSetRequest(request, {});
    await nextTurn();
    assert.deepEqual(writes.at(-1), ['set_limit_hum', expected]);
    assert.equal(limit.value, expected);
    assert.equal(await limit.handleGetRequest(), expected);
  }
  // Both writes finish before the first deferred HomeKit correction.
  corrections.length = 0;
  await limit.handleSetRequest(0, {});
  await limit.handleGetRequest();
  await limit.handleSetRequest(70, {});
  await nextTurn();
  assert.deepEqual(corrections, [70]);
  codes.push(-1);
  await assert.rejects(limit.handleSetRequest(20), unavailable);
  assert.equal(device.getTargetHumiditySafe(), 70);
  status.limit_hum = 50;
  await miot.pollProperties();
  assert.equal(limit.value, 50);
});
