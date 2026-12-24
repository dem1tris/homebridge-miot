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
  miot.connection.setMiotProperties = async ([{ piid, value }]) => {
    writes.push([piid, value]);
    await nextTurn();
    return [{ code: codes.shift() ?? 0 }];
  };

  device.initDeviceAccessory(hap.uuid.generate(model), config, { hap, platformAccessory: hap.Accessory }, {});
  const wrapper = device.getAccessoryWrapper();
  const accessory = wrapper.getAccessory();
  const main = accessory.getService(hap.Service.HumidifierDehumidifier);
  const fan = accessory.getService(hap.Service.Fanv2);
  return {
    miot, device, writes, codes, wrapper, accessory, main, fan,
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
  assert.deepEqual(writes, [[1, false], [1, true], [2, 0]]);
  for (const invalid of [null, 4, '1']) {
    device.fanLevelProp().updateInternalValue(invalid);
    await assert.rejects(builtIn.handleGetRequest(), unavailable);
    await assert.rejects(speed.handleGetRequest(), unavailable);
  }
});

test('CB1 ignores cached On while unplugged and recovers on the next successful poll', async () => {
  const { miot, main, power, speed, writes } = await setup({ synced: false });
  const cloud = new MiCloud(logger);
  miot.miotSend = (method, params) => cloud.miioCall('id', method, params);
  const cached = { '2.1': true, '2.2': 1, '2.3': 127, '3.1': 46, '3.2': 21, '4.1': true, '5.1': false };
  let queries = 0;
  let available = true;
  miot.connection.getMiotProperties = async params => {
    queries++;
    if (!available) return [{ code: -704042011 }];
    return params.map(({ siid, piid }) => ({ code: 0, value: cached[siid + '.' + piid] }));
  };
  const readings = [power, speed, main.getCharacteristic(C.CurrentRelativeHumidity), main.getCharacteristic(RelativeHumidityHumidifierThreshold)];
  for (const count of [0, 1]) {
    cloud.request = async () => ({ code: -2, message: 'device offline' });
    await assert.rejects(miot.pollProperties(), Errors.DeviceNotOnline);
    assert.equal(queries, count);
    assert.ok(readings.every(ch => ch.statusCode === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    for (const ch of readings) await assert.rejects(ch.handleGetRequest(), unavailable);
    await assert.rejects(power.handleSetRequest(0), unavailable);
    assert.deepEqual(writes, []);

    cloud.request = async () => ({ code: 0, result: [50] });
    if (count === 1) {
      available = false;
      await assert.rejects(miot.pollProperties(), Errors.DeviceNotOnline);
      await assert.rejects(power.handleGetRequest(), unavailable);
      available = true;
    }
    await miot.pollProperties();
    assert.deepEqual(await Promise.all(readings.map(ch => ch.handleGetRequest())), [1, 50, 46, 50]);
  }
  cloud.request = async () => ({ code: -2, message: 'request timeout' });
  await miot.pollProperties();
  assert.equal(await power.handleGetRequest(), 1);
});

test('CB1 preserves existing fan level switches and their service IDs by default', async () => {
  const { accessory, fan } = await setup({ config: { fanLevelControl: true } });
  assert.equal(fan, undefined);
  const switches = accessory.services.filter(s => s.subtype?.startsWith('humidifierFanLevelService'));
  assert.deepEqual(switches.map(s => s.subtype), ['', '1', '2', '3'].map(id => 'humidifierFanLevelService' + id));
  assert.ok(switches.every(s => s.UUID === hap.Service.Switch.UUID));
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
  assert.deepEqual(writes, [[1, true]]);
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
  assert.deepEqual(writes, [[2, 0]]);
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
        assert.deepEqual(writes, [[2, 3], [1, false]]);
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
  assert.deepEqual(writes, [[1, true], [2, 3]]);
});

test('Off flushes a pending drag without waiting for the timer or turning back on', async () => {
  const { device, writes, speed, power } = await setup();
  device.onProp().updateInternalValue(true);
  const pending = speed.handleSetRequest(75);
  await nextTurn();
  await power.handleSetRequest(0);
  await pending;
  assert.deepEqual(writes, [[2, 2], [1, false]]);
  assert.equal(device.isOn(), false);
});

test('CB1 reads the cached limit in HomeKit and coalesces humidity polls', async () => {
  const { miot, device, main } = await setup();
  const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
  const requests = [];
  let reading = '70';
  miot.miotSend = async (method, params) => {
    requests.push([method, params]);
    return [reading];
  };
  await assert.rejects(limit.handleGetRequest(), unavailable);
  assert.deepEqual(requests, []);
  await Promise.all([device.refreshTargetHumidity(), device.refreshTargetHumidity()]);
  assert.equal(await limit.handleGetRequest(), 70);
  assert.deepEqual(requests, [['get_prop', ['limit_hum']]]);
  for (const invalid of [20, 45, 90, null]) await assert.rejects(device.setTargetHumidity(invalid), RangeError);
  assert.equal(requests.length, 1);
  reading = null;
  await device.refreshTargetHumidity();
  assert.equal(device.getTargetHumiditySafe(), undefined);
  reading = 50;
  await device.refreshTargetHumidity();
  assert.equal(await limit.handleGetRequest(), 50);
  device.deviceDisconnected();
  assert.equal(device.getTargetHumiditySafe(), undefined);
});

test('CB1 exposes only humidification and corrects HomeKit to the last confirmed preset', async () => {
  const { miot, device, main, mode } = await setup({ config: { onlyMainService: true } });
  assert.deepEqual([mode.props.minValue, mode.props.maxValue, mode.props.validValues], [1, 1, [1]]);
  assert.equal(main.testCharacteristic(C.RelativeHumidityDehumidifierThreshold), false);
  assert.ok(main.testCharacteristic(C.CurrentRelativeHumidity));
  const limit = main.getCharacteristic(RelativeHumidityHumidifierThreshold);
  assert.deepEqual([limit.props.minValue, limit.props.maxValue, limit.props.minStep], [0, 100, 10]);
  miot.miotSend = async () => [70];
  await device.refreshTargetHumidity();
  assert.equal(await limit.handleGetRequest(), 70);
  const writes = [];
  miot.miotSend = async (method, params) => {
    writes.push([method, params]);
    return ['ok'];
  };
  await Promise.all(presets.map(value => limit.handleSetRequest(value)));
  assert.deepEqual(writes, presets.map(value => ['set_limit_hum', [value]]));
  const corrections = [];
  limit.on('change', change => {
    if (change.reason === 'event') corrections.push(change.newValue);
  });
  await nextTurn();
  for (const [request, expected] of [[0, 30], [44, 40], [45, 50], [100, 80]]) {
    await limit.handleSetRequest(request, {});
    await nextTurn();
    assert.deepEqual(writes.at(-1), ['set_limit_hum', [expected]]);
    assert.equal(limit.value, expected);
    assert.equal(await limit.handleGetRequest(), expected);
  }
  corrections.length = 0;
  await limit.handleSetRequest(0, {});
  await limit.handleGetRequest();
  await limit.handleSetRequest(70, {});
  await nextTurn();
  assert.deepEqual(corrections, [70]);
  miot.miotSend = async () => ['error'];
  await assert.rejects(limit.handleSetRequest(20), unavailable);
  assert.equal(device.getTargetHumiditySafe(), 70);
  await device.refreshTargetHumidity();
  await assert.rejects(limit.handleGetRequest(), unavailable);
  miot.miotSend = async () => [50];
  await device.refreshTargetHumidity();
  assert.equal(limit.value, 50);
});
