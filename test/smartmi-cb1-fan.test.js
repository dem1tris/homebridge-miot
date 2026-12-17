const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const MiotDevice = require('../lib/protocol/MiotDevice.js');
const SmartmiCb1 = require('../lib/modules/humidifier/devices/zhimi.humidifier.cb1.js');

const hapPackage = process.env.HOME_BRIDGE_HAP_TEST_PACKAGE || 'hap-nodejs';
const hap = require(hapPackage);
const { IdentifierCache } = require(path.join(hapPackage, 'dist/lib/model/IdentifierCache.js'));
const logger = { info() {}, warn() {}, debug() {}, deepDebug() {}, error(error) { throw error; } };

async function setup() {
  const miot = new MiotDevice('192.0.2.1', 'test-token', 'cb1', 'zhimi.humidifier.cb1', 'Smartmi', logger);
  const device = new SmartmiCb1(miot, 'Smartmi', logger);
  await device.initDevice();
  miot.isConnected = () => true;
  device.onProp().updateInternalValue(false);
  device.fanLevelProp().updateInternalValue(1);
  const uuid = hap.uuid.generate('CB1 fan controls');
  function makeAccessory(config) {
    const api = { hap, platformAccessory: hap.Accessory };
    device.initDeviceAccessory(uuid, config, api, {});
    return device.getAccessoryWrapper();
  }
  return { miot, device, makeAccessory };
}

test('CB1 exposes one four-step speed slider and confirms ordered writes, power and external changes', async () => {
  const { Active, RotationSpeed, RelativeHumidityHumidifierThreshold } = hap.Characteristic;
  const { miot, device, makeAccessory } = await setup();
  const fanServices = wrapper => wrapper.getAccessory().services.filter(s => s.UUID === hap.Service.Fanv2.UUID);
  assert.equal(fanServices(makeAccessory({ fanLevelControl: false })).length, 0);
  assert.equal(fanServices(makeAccessory({ fanLevelControl: true, onlyMainService: true })).length, 0);
  const wrapper = makeAccessory({ fanLevelControl: true });
  const fans = fanServices(wrapper);
  assert.equal(fans.length, 1);
  assert.ok(!wrapper.getAccessory().services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
  const humidifier = wrapper.getAccessory().getService(hap.Service.HumidifierDehumidifier);
  assert.ok(wrapper.getAccessory().getService(hap.Service.HumiditySensor));
  assert.ok(humidifier.testCharacteristic(hap.Characteristic.CurrentRelativeHumidity));
  assert.ok(humidifier.testCharacteristic(RotationSpeed));
  assert.ok(humidifier.testCharacteristic(RelativeHumidityHumidifierThreshold));
  const active = fans[0].getCharacteristic(Active);
  const speed = fans[0].getCharacteristic(RotationSpeed);
  assert.deepEqual([speed.props.minValue, speed.props.maxValue, speed.props.minStep], [0, 100, 25]);
  assert.equal(await speed.handleGetRequest(), 0);

  const writes = [];
  let responseCode = 0;
  miot.setMiotProperties = async ([property]) => {
    writes.push([property.piid, property.value]);
    await new Promise(resolve => setImmediate(resolve));
    return [{ code: responseCode }];
  };
  await Promise.all([speed.handleSetRequest(75), speed.handleSetRequest(50)]);
  assert.deepEqual(writes, [[1, true], [2, 2], [2, 1]]);
  assert.equal(await active.handleGetRequest(), Active.ACTIVE);
  assert.equal(await speed.handleGetRequest(), 50);

  const unavailable = status => status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
  responseCode = -1;
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  assert.equal(device.getFanLevel(), 1);
  responseCode = 0;
  for (const [percent, level] of [[100, 3], [25, 0]]) {
    await speed.handleSetRequest(percent);
    assert.equal(device.getFanLevel(), level);
    assert.equal(await speed.handleGetRequest(), percent);
  }
  await speed.handleSetRequest(0);
  assert.equal(device.isOn(), false);
  assert.equal(device.getFanLevel(), 0);
  assert.equal(await active.handleGetRequest(), Active.INACTIVE);
  responseCode = -1;
  const beforePowerFailure = writes.length;
  await assert.rejects(speed.handleSetRequest(100), unavailable);
  assert.deepEqual(writes.slice(beforePowerFailure), [[1, true]]);
  responseCode = 0;
  await active.handleSetRequest(Active.ACTIVE);
  assert.equal(await speed.handleGetRequest(), 25);

  device.fanLevelProp().updateInternalValue(2);
  wrapper.updateAccessoryStatus();
  assert.equal(speed.value, 75);
  device.onProp().updateInternalValue(false);
  wrapper.updateAccessoryStatus();
  assert.equal(active.value, Active.INACTIVE);
  assert.equal(speed.value, 0);
  const sharedPower = humidifier.getCharacteristic(Active);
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
  const { miot, device, makeAccessory } = await setup();
  const accessory = makeAccessory({ fanLevelControl: true }).getAccessory();
  const speed = hap.Characteristic.RotationSpeed;
  const builtIn = accessory.getService(hap.Service.HumidifierDehumidifier).getCharacteristic(speed);
  const separate = accessory.getService(hap.Service.Fanv2).getCharacteristic(speed);
  device.onProp().updateInternalValue(true);
  const levels = [];
  miot.setMiotProperties = async ([property]) => {
    levels.push(property.value);
    return [{ code: 0 }];
  };
  await Promise.all([builtIn.handleSetRequest(75), separate.handleSetRequest(25)]);
  assert.deepEqual(levels, [3, 0]);
  assert.equal(await separate.handleGetRequest(), 25);
  assert.equal(await builtIn.handleGetRequest(), 0);
  assert.equal(device.isOn(), true);
});

test('a bundled HomeKit Off takes priority over the saved speed and humidifier mode in either order', async () => {
  const { miot, device, makeAccessory } = await setup();
  const accessory = makeAccessory({ fanLevelControl: true }).getAccessory();
  const bridge = new hap.Bridge('Test bridge', hap.uuid.generate('cb1 bridge'));
  bridge.addBridgedAccessory(accessory);
  bridge._assignIDs(new IdentifierCache('52:00:00:00:00:42'));
  const fan = accessory.getService(hap.Service.Fanv2);
  const main = accessory.getService(hap.Service.HumidifierDehumidifier);
  const C = hap.Characteristic;
  const speed = fan.getCharacteristic(C.RotationSpeed);
  const mode = main.getCharacteristic(C.TargetHumidifierDehumidifierState);
  const writes = [];
  miot.setMiotProperties = async ([property]) => {
    writes.push([property.piid, property.value]);
    return [{ code: 0 }];
  };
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
      const result = await new Promise((resolve, reject) => {
        bridge.handleSetCharacteristics({}, { characteristics }, (error, response) => {
          if (error) reject(error);
          else resolve(response.characteristics);
        });
      });
      assert.ok(result.every(entry => entry.status === hap.HAPStatus.SUCCESS));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(writes, [[1, false]]);
      assert.equal(speed.value, 0);
      assert.equal(device.getFanLevel(), 1);
      await speed.handleSetRequest(75);
      assert.deepEqual(writes.slice(1), [[1, true], [2, 2]]);
    }
  }
});

test('replacing the four switches preserves the humidifier IDs and keeps the slider stable across restarts', async () => {
  const { device, makeAccessory } = await setup();
  const identifiers = new IdentifierCache('52:00:00:00:00:41');
  const original = makeAccessory({ fanLevelControl: false }).getAccessory();
  for (const suffix of ['', '1', '2', '3']) {
    original.addService(hap.Service.Switch, 'Old speed ' + (suffix || 'Auto'), 'humidifierFanLevelService' + suffix);
  }
  const assignIds = accessory => {
    accessory.bridged = true;
    accessory._assignIDs(identifiers);
  };
  const identities = accessory => {
    const main = accessory.getService(hap.Service.HumidifierDehumidifier);
    return [accessory.aid, main.iid, main.getCharacteristic(hap.Characteristic.RelativeHumidityHumidifierThreshold).iid];
  };
  assignIds(original);
  const oldIds = identities(original);
  let fanId;
  for (let restart = 0; restart < 2; restart++) {
    const restored = makeAccessory({ fanLevelControl: true });
    const accessory = restored.getAccessory();
    assignIds(accessory);
    assert.deepEqual(identities(accessory), oldIds);
    assert.ok(!accessory.services.some(s => s.subtype?.startsWith('humidifierFanLevelService')));
    const fan = accessory.getService(hap.Service.Fanv2);
    const speed = fan.getCharacteristic(hap.Characteristic.RotationSpeed);
    if (restart === 0) fanId = [fan.iid, speed.iid];
    else assert.deepEqual([fan.iid, speed.iid], fanId);
    device.onProp().updateInternalValue(true);
    device.fanLevelProp().updateInternalValue(restart);
    restored.updateAccessoryStatus();
    assert.equal(speed.value, 25 * (restart + 1));
  }
});
