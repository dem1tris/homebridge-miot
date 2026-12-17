const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { promisify } = require('node:util');
const MiotDevice = require('../lib/protocol/MiotDevice.js');

const hapPackage = process.env.HOME_BRIDGE_HAP_TEST_PACKAGE || 'hap-nodejs';
const hap = require(hapPackage);
const { IdentifierCache } = require(path.join(hapPackage, 'dist/lib/model/IdentifierCache.js'));
const C = hap.Characteristic;
const { Active, RotationSpeed, RelativeHumidityHumidifierThreshold } = C;
const unavailable = code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
const logger = { info() {}, warn() {}, debug() {}, deepDebug() {}, error(error) { throw error; } };
const presets = [30, 40, 50, 60, 70, 80];

async function setup(model = 'zhimi.humidifier.cb1') {
  const Device = require('../lib/modules/humidifier/devices/' + model + '.js');
  const miot = new MiotDevice('192.0.2.1', 'test-token', 'id', model, 'Test', logger);
  const device = new Device(miot, 'Test', logger);
  await device.initDevice();
  miot.isConnected = () => true;
  device.onProp().updateInternalValue(false);
  device.fanLevelProp()?.updateInternalValue(1);

  const writes = [], codes = [];
  miot.setMiotProperties = async ([{ piid, value }]) => {
    writes.push([piid, value]);
    await nextTurn();
    return [{ code: codes.shift() ?? 0 }];
  };

  function makeAccessory(config = { fanLevelControl: true }) {
    device.initDeviceAccessory(hap.uuid.generate(model), config, { hap, platformAccessory: hap.Accessory }, {});
    const wrapper = device.getAccessoryWrapper();
    const accessory = wrapper.getAccessory();
    const main = accessory.getService(hap.Service.HumidifierDehumidifier);
    const fan = accessory.getService(hap.Service.Fanv2);
    return { wrapper, accessory, main, fan, speed: fan?.getCharacteristic(RotationSpeed) };
  }
  return { miot, device, writes, codes, makeAccessory };
}

test('standard humidifiers expose only supported controls and report failed commands', async () => {
  for (const model of ['zhimi.humidifier.ca1', 'zhimi.humidifier.ca4', 'deerma.humidifier.jsq1']) {
    const { device, miot, codes, makeAccessory } = await setup(model);
    const { main, fan } = makeAccessory();
    assert.equal(fan, undefined);
    const active = main.getCharacteristic(Active);
    const current = main.getCharacteristic(C.CurrentHumidifierDehumidifierState);
    const mode = main.getCharacteristic(C.TargetHumidifierDehumidifierState);
    await Promise.all([active.handleSetRequest(Active.INACTIVE), mode.handleSetRequest(1)]);
    assert.equal(device.isOn(), false);
    assert.equal(await current.handleGetRequest(), C.CurrentHumidifierDehumidifierState.INACTIVE);
    codes.push(-1);
    await assert.rejects(active.handleSetRequest(Active.ACTIVE), unavailable);
    await mode.handleSetRequest(1);
    assert.equal(await current.handleGetRequest(), C.CurrentHumidifierDehumidifierState.HUMIDIFYING);

    assert.equal(main.testCharacteristic(RelativeHumidityHumidifierThreshold), model !== 'zhimi.humidifier.ca1');
    if (!device.supportsTargetHumidity()) continue;
    const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
    await assert.rejects(limit.handleGetRequest(), unavailable);
    device.targetHumidityProp().updateInternalValue('54');
    codes.push(-1);
    await assert.rejects(limit.handleSetRequest(46), unavailable);
    assert.equal(await limit.handleGetRequest(), 54);
    await limit.handleSetRequest(47);
    assert.equal(await limit.handleGetRequest(), 47);
    miot.isConnected = () => false;
    await assert.rejects(limit.handleGetRequest(), unavailable);
  }
});

test('CB1 exposes one four-step speed slider and confirms ordered writes, power and external changes', async () => {
  const { miot, device, makeAccessory, writes, codes } = await setup();
  assert.equal(makeAccessory({ fanLevelControl: false }).fan, undefined);
  assert.equal(makeAccessory({ fanLevelControl: true, onlyMainService: true }).fan, undefined);
  const { wrapper, accessory, main, fan, speed } = makeAccessory();
  assert.equal(accessory.services.filter(s => s.UUID === hap.Service.Fanv2.UUID).length, 1);
  assert.ok(!accessory.services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
  assert.ok(accessory.getService(hap.Service.HumiditySensor));
  for (const type of [C.CurrentRelativeHumidity, RotationSpeed, RelativeHumidityHumidifierThreshold]) {
    assert.ok(main.testCharacteristic(type));
  }
  const active = fan.getCharacteristic(Active);
  assert.deepEqual([speed.props.minValue, speed.props.maxValue, speed.props.minStep], [0, 100, 25]);
  assert.equal(await speed.handleGetRequest(), 0);

  await Promise.all([speed.handleSetRequest(75), speed.handleSetRequest(50)]);
  assert.deepEqual(writes, [[1, true], [2, 2], [2, 1]]);
  assert.equal(await active.handleGetRequest(), Active.ACTIVE);
  assert.equal(await speed.handleGetRequest(), 50);

  codes.push(-1);
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  assert.equal(device.getFanLevel(), 1);
  for (const [percent, level] of [[100, 3], [25, 0]]) {
    await speed.handleSetRequest(percent);
    assert.equal(device.getFanLevel(), level);
    assert.equal(await speed.handleGetRequest(), percent);
  }
  await speed.handleSetRequest(0);
  assert.equal(device.isOn(), false);
  assert.equal(device.getFanLevel(), 0);
  assert.equal(await active.handleGetRequest(), Active.INACTIVE);
  codes.push(-1);
  const beforePowerFailure = writes.length;
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  assert.deepEqual(writes.slice(beforePowerFailure), [[1, true]]);
  await active.handleSetRequest(Active.ACTIVE);
  assert.equal(await speed.handleGetRequest(), 25);

  device.fanLevelProp().updateInternalValue(2);
  wrapper.updateAccessoryStatus();
  assert.equal(speed.value, 75);
  device.onProp().updateInternalValue(false);
  wrapper.updateAccessoryStatus();
  assert.equal(active.value, Active.INACTIVE);
  assert.equal(speed.value, 0);
  const sharedPower = main.getCharacteristic(Active);
  const beforePairedWrite = writes.length;
  await Promise.all([active.handleSetRequest(Active.ACTIVE), speed.handleSetRequest(50)]);
  assert.deepEqual(writes.slice(beforePairedWrite), [[1, true], [2, 1]]);
  await Promise.all([speed.handleSetRequest(75), sharedPower.handleSetRequest(Active.INACTIVE)]);
  assert.equal(device.isOn(), false);
  assert.equal(await speed.handleGetRequest(), 0);
  const count = writes.length;
  miot.isConnected = () => false;
  wrapper.updateAccessoryStatus();
  await assert.rejects(speed.handleGetRequest(), unavailable);
  await assert.rejects(speed.handleSetRequest(50), unavailable);
  await assert.rejects(active.handleSetRequest(Active.ACTIVE), unavailable);
  assert.equal(writes.length, count);
});

test('the built-in and separate fan controls apply levels in request order', async () => {
  const { device, makeAccessory, writes } = await setup();
  const { main, speed } = makeAccessory();
  const builtIn = main.getCharacteristic(RotationSpeed);
  device.onProp().updateInternalValue(true);
  await Promise.all([builtIn.handleSetRequest(75), speed.handleSetRequest(25)]);
  assert.deepEqual(writes, [[2, 3], [2, 0]]);
  assert.equal(await speed.handleGetRequest(), 25);
  assert.equal(await builtIn.handleGetRequest(), 0);
  assert.equal(device.isOn(), true);
});

test('HomeKit saves a bundled speed before Off in either order, without powering on', async () => {
  const { device, makeAccessory, writes } = await setup();
  const { accessory, main, fan, speed } = makeAccessory();
  const bridge = new hap.Bridge('Test bridge', hap.uuid.generate('cb1 bridge'));
  bridge.addBridgedAccessory(accessory);
  bridge._assignIDs(new IdentifierCache('52:00:00:00:00:42'));
  const send = promisify(bridge.handleSetCharacteristics.bind(bridge));
  const mode = main.getCharacteristic(C.TargetHumidifierDehumidifierState);
  for (const service of [main, fan]) {
    for (const offFirst of [true, false]) {
      device.onProp().updateInternalValue(true);
      device.fanLevelProp().updateInternalValue(1);
      writes.length = 0;
      const entries = [
        [service.getCharacteristic(C.Active), C.Active.INACTIVE],
        [main.getCharacteristic(C.RotationSpeed), 75],
        [speed, 100],
        [mode, C.TargetHumidifierDehumidifierState.HUMIDIFIER]
      ];
      if (!offFirst) entries.reverse();
      const characteristics = entries.map(([characteristic, value]) => ({
        aid: accessory.aid, iid: characteristic.iid, value
      }));
      const result = await send({}, { characteristics });
      assert.ok(result.characteristics.every(entry => entry.status === hap.HAPStatus.SUCCESS));
      await nextTurn();
      assert.deepEqual(writes, [[2, 3], [1, false]]);
      assert.equal(speed.value, 0);
      assert.equal(device.getFanLevel(), 3);
      await service.getCharacteristic(Active).handleSetRequest(Active.ACTIVE);
      assert.deepEqual(writes.slice(2), [[1, true]]);
      assert.equal(await speed.handleGetRequest(), 100);
    }
  }
});

test('saving Auto while off never turns on the CB1, and a failed speed write cannot prevent Off', async () => {
  const { device, makeAccessory, writes, codes } = await setup();
  const { main, speed } = makeAccessory();
  const power = main.getCharacteristic(Active);
  await Promise.all([speed.handleSetRequest(25), power.handleSetRequest(Active.INACTIVE)]);
  assert.deepEqual(writes, [[2, 0]]);
  assert.equal(device.isOn(), false);
  await power.handleSetRequest(Active.ACTIVE);
  assert.equal(await speed.handleGetRequest(), 25);

  codes.push(-1);
  const batch = [power.handleSetRequest(Active.INACTIVE), speed.handleSetRequest(75)];
  await assert.rejects(Promise.all(batch), unavailable);
  assert.deepEqual(writes.slice(-2), [[2, 2], [1, false]]);
  assert.equal(device.isOn(), false);
  assert.equal(device.getFanLevel(), 0);
});

test('replacing the four switches preserves the humidifier IDs and keeps the slider stable across restarts', async () => {
  const { device, makeAccessory } = await setup();
  const identifiers = new IdentifierCache('52:00:00:00:00:41');
  const original = makeAccessory({ fanLevelControl: false }).accessory;
  for (const suffix of ['', '1', '2', '3']) {
    original.addService(hap.Service.Switch, 'Old speed ' + (suffix || 'Auto'), 'humidifierFanLevelService' + suffix);
  }
  const assignIds = accessory => {
    accessory.bridged = true;
    accessory._assignIDs(identifiers);
  };
  const identities = accessory => {
    const main = accessory.getService(hap.Service.HumidifierDehumidifier);
    return [accessory.aid, main.iid, main.getCharacteristic(RelativeHumidityHumidifierThreshold).iid];
  };
  assignIds(original);
  const oldIds = identities(original);
  let fanId;
  for (let restart = 0; restart < 2; restart++) {
    const { wrapper, accessory, fan, speed } = makeAccessory();
    assignIds(accessory);
    assert.deepEqual(identities(accessory), oldIds);
    assert.ok(!accessory.services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
    if (restart === 0) fanId = [fan.iid, speed.iid];
    else assert.deepEqual([fan.iid, speed.iid], fanId);
    device.onProp().updateInternalValue(true);
    device.fanLevelProp().updateInternalValue(restart);
    wrapper.updateAccessoryStatus();
    assert.equal(speed.value, 25 * (restart + 1));
  }
});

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
  const { miot, device, makeAccessory } = await setup();
  const { wrapper, main } = makeAccessory({ onlyMainService: true });
  const state = main.getCharacteristic(C.TargetHumidifierDehumidifierState);
  assert.deepEqual(state.props.validValues, [1]);
  assert.equal(state.props.minValue, 1);
  assert.equal(state.props.maxValue, 1);
  assert.equal(await state.handleGetRequest(), 1);
  assert.equal(main.testCharacteristic(C.RelativeHumidityDehumidifierThreshold), false);
  for (const value of [0, 2]) {
    assert.throws(() => wrapper.setTargetHumidifierDehumidifierState(value),
      { hapStatus: hap.HAPStatus.INVALID_VALUE_IN_REQUEST });
  }
  assert.equal(await main.getCharacteristic(C.CurrentHumidifierDehumidifierState).handleGetRequest(),
    C.CurrentHumidifierDehumidifierState.INACTIVE);
  const limit = main.getCharacteristic(C.RelativeHumidityHumidifierThreshold);
  assert.deepEqual([limit.props.minValue, limit.props.maxValue, limit.props.minStep], [0, 100, 10]);
  miot.miotSend = async () => [70];
  assert.equal(await limit.handleGetRequest(), 70);
  const writes = [];
  miot.miotSend = async (method, params) => {
    writes.push([method, params]);
    return ['ok'];
  };
  for (const value of presets) {
    await limit.handleSetRequest(value);
    assert.equal(await limit.handleGetRequest(), value);
  }
  assert.deepEqual(writes, presets.map(value => ['set_limit_hum', [value]]));
  const corrections = [];
  limit.on('change', change => {
    if (change.reason === 'event') corrections.push(change.newValue);
  });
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
