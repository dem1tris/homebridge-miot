const assert = require('node:assert/strict');
const test = require('node:test');
const MiotDevice = require('../lib/protocol/MiotDevice.js');
const SmartmiCb1 = require('../lib/modules/humidifier/devices/zhimi.humidifier.cb1.js');
const hap = require(process.env.HOME_BRIDGE_HAP_TEST_PACKAGE || 'hap-nodejs');

const logger = { info() {}, warn() {}, debug() {}, deepDebug() {}, error(error) { throw error; } };
async function setup() {
  const miot = new MiotDevice('192.0.2.1', 'test-token', 'cb1', 'zhimi.humidifier.cb1', 'Smartmi', logger);
  const device = new SmartmiCb1(miot, 'Smartmi', logger);
  await device.initDevice();
  miot.isConnected = () => true;
  return { miot, device };
}

test('CB1 shares the initial humidity read, orders writes, and recovers after an invalid reply', async () => {
  const { miot, device } = await setup();
  const requests = [];
  let reading = '70';
  let ack = 'ok';
  miot.miotSend = async (method, params) => {
    requests.push([method, params]);
    return method === 'get_prop' ? [reading] : [ack];
  };
  await Promise.all([device.initialPropertyFetchDone(), device.readTargetHumiditySafe(), device.allPropertiesUpdated()]);
  assert.deepEqual(requests, [['get_prop', ['limit_hum']]]);
  assert.equal(device.getTargetHumiditySafe(), 70);
  const presets = [30, 40, 50, 60, 70, 80];
  await Promise.all(presets.map(value => device.setTargetHumiditySafe(value)));
  assert.deepEqual(requests.slice(1), presets.map(value => ['set_limit_hum', [value]]));
  assert.equal(device.getTargetHumiditySafe(), 80);
  for (const invalid of [20, 45, 90, null]) await assert.rejects(device.setTargetHumiditySafe(invalid));
  assert.equal(requests.length, 7);
  ack = 'error';
  await assert.rejects(device.setTargetHumiditySafe(40));
  assert.equal(device.getTargetHumiditySafe(), 80);
  reading = null;
  await device.allPropertiesUpdated();
  assert.equal(device.getTargetHumiditySafe(), undefined);
  reading = 50;
  assert.equal(await device.readTargetHumiditySafe(), 50);
  device.deviceDisconnected();
  assert.equal(device.getTargetHumiditySafe(), undefined);
});

test('CB1 HomeKit allows only humidification and reports the real threshold or an error', async () => {
  const C = hap.Characteristic;
  const { miot, device } = await setup();
  device.initDeviceAccessory(hap.uuid.generate('cb1 threshold'),
    { onlyMainService: true }, { hap, platformAccessory: hap.Accessory }, {});
  const wrapper = device.getAccessoryWrapper();
  const service = wrapper.getAccessory().getService(hap.Service.HumidifierDehumidifier);
  const state = service.getCharacteristic(C.TargetHumidifierDehumidifierState);
  assert.deepEqual(state.props.validValues, [1]);
  assert.equal(state.props.minValue, 1);
  assert.equal(state.props.maxValue, 1);
  assert.equal(await state.handleGetRequest(), 1);
  assert.equal(service.testCharacteristic(C.RelativeHumidityDehumidifierThreshold), false);
  for (const value of [0, 2]) {
    assert.throws(() => wrapper.setTargetHumidifierDehumidifierState(value),
      { hapStatus: hap.HAPStatus.INVALID_VALUE_IN_REQUEST });
  }
  device.onProp().updateInternalValue(false);
  assert.equal(await service.getCharacteristic(C.CurrentHumidifierDehumidifierState).handleGetRequest(),
    C.CurrentHumidifierDehumidifierState.INACTIVE);
  const limit = service.getCharacteristic(C.RelativeHumidityHumidifierThreshold);
  assert.deepEqual([limit.props.minValue, limit.props.maxValue, limit.props.minStep], [0, 100, 10]);
  miot.miotSend = async () => [70];
  assert.equal(await limit.handleGetRequest(), 70);
  const writes = [];
  miot.miotSend = async (method, params) => {
    writes.push([method, params]);
    return ['ok'];
  };
  const presets = [30, 40, 50, 60, 70, 80];
  for (const value of presets) {
    await limit.handleSetRequest(value);
    assert.equal(await limit.handleGetRequest(), value);
  }
  assert.deepEqual(writes, presets.map(value => ['set_limit_hum', [value]]));
  const corrections = [];
  limit.on('change', change => {
    if (change.reason === 'event') corrections.push(change.newValue);
  });
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  for (const [request, expected] of [[0, 30], [20, 30], [44, 40], [45, 50], [90, 80], [100, 80]]) {
    await limit.handleSetRequest(request, {});
    await nextTurn();
    assert.deepEqual(writes.at(-1), ['set_limit_hum', [expected]]);
    assert.equal(limit.value, expected);
    assert.deepEqual(corrections.splice(0), [expected]);
    assert.equal(await limit.handleGetRequest(), expected);
  }
  // An immediate read and a newer write may both precede the pending correction.
  await limit.handleSetRequest(0, {});
  assert.equal(await limit.handleGetRequest(), 30);
  await limit.handleSetRequest(70, {});
  await nextTurn();
  assert.equal(limit.value, 70);
  assert.deepEqual(corrections.splice(0), [70]);
  const unavailable = code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
  miot.miotSend = async () => ['error'];
  await assert.rejects(limit.handleSetRequest(20, {}), unavailable);
  await nextTurn();
  assert.deepEqual(corrections, []);
  assert.equal(device.getTargetHumiditySafe(), 70);
  await device.allPropertiesUpdated();
  assert.equal(limit.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  await assert.rejects(limit.handleGetRequest(), unavailable);
  miot.miotSend = async () => [50];
  await device.allPropertiesUpdated();
  assert.equal(limit.value, 50);
  miot.isConnected = () => false;
  await assert.rejects(limit.handleSetRequest(100, {}), unavailable);
  await nextTurn();
  assert.deepEqual(corrections, []);
});
