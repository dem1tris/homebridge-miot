const HumidifierDevice = require('../HumidifierDevice.js');
const SmartmiCb1Accessory = require('../SmartmiCb1Accessory.js');

const TARGET_HUMIDITY_RANGE = [30, 80, 10];

function isTargetHumidity(value) {
  const [min, max, step] = TARGET_HUMIDITY_RANGE;
  return Number.isInteger(value) && value >= min && value <= max && (value - min) % step === 0;
}

class ZhimiHumidifierCb1 extends HumidifierDevice {
  constructor(miotDevice, name, logger) {
    super(miotDevice, name, logger);
  }


  /*----------========== DEVICE INFO ==========----------*/

  getDeviceName() {
    return 'Smartmi Air Humidifier 2';
  }

  getMiotSpecUrl() {
    return 'https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:humidifier:0000A00E:zhimi-cb1:1';
  }


  /*----------========== CONFIG ==========----------*/

  requiresMiCloud() {
    return true;
  }


  /*----------========== METADATA ==========----------*/

  initDeviceServices() {
    this.createServiceByString('{"siid":2,"type":"urn:miot-spec-v2:service:humidifier:00007818:zhimi-cb1:1","description":"Humidifier"}');
    this.createServiceByString('{"siid":3,"type":"urn:miot-spec-v2:service:environment:0000780A:zhimi-cb1:1","description":"Environment"}');
    this.createServiceByString('{"siid":4,"type":"urn:miot-spec-v2:service:alarm:00007804:zhimi-cb1:1","description":"Alarm"}');
    this.createServiceByString('{"siid":5,"type":"urn:miot-spec-v2:service:physical-controls-locked:00007807:zhimi-cb1:1","description":"Physical Control Locked"}');
  }

  initDeviceProperties() {
    this.addPropertyByString('humidifier:on', '{"siid":2,"piid":1,"type":"urn:miot-spec-v2:property:on:00000006:zhimi-cb1:1","description":"Switch Status","format":"bool","access":["read","write","notify"]}');
    this.addPropertyByString('humidifier:fan-level', '{"siid":2,"piid":2,"type":"urn:miot-spec-v2:property:fan-level:00000016:zhimi-cb1:1","description":"Fan Level","format":"uint8","access":["read","write","notify"],"valueList":[{"value":0,"description":"Auto"},{"value":1,"description":"Level1"},{"value":2,"description":"Level2"},{"value":3,"description":"Level3"}]}');
    this.addPropertyByString('humidifier:water-level', '{"siid":2,"piid":3,"type":"urn:miot-spec-v2:property:water-level:0000003D:zhimi-cb1:1","description":"Water Level","format":"uint8","access":["read","notify"],"valueRange":[0,127,1]}');
    this.addPropertyByString('environment:relative-humidity', '{"siid":3,"piid":1,"type":"urn:miot-spec-v2:property:relative-humidity:0000000C:zhimi-cb1:1","description":"Relative Humidity","format":"uint8","access":["read","notify"],"unit":"percentage","valueRange":[0,100,1]}');
    this.addPropertyByString('environment:temperature', '{"siid":3,"piid":2,"type":"urn:miot-spec-v2:property:temperature:00000020:zhimi-cb1:1","description":"Temperature","format":"float","access":["read","notify"],"unit":"celsius","valueRange":[-40,125,0.1]}');
    this.addPropertyByString('alarm:alarm', '{"siid":4,"piid":1,"type":"urn:miot-spec-v2:property:alarm:00000012:zhimi-cb1:1","description":"Alarm","format":"bool","access":["read","write","notify"]}');
    this.addPropertyByString('physical-controls-locked:physical-controls-locked', '{"siid":5,"piid":1,"type":"urn:miot-spec-v2:property:physical-controls-locked:0000001D:zhimi-cb1:1","description":"Physical Control Locked","format":"bool","access":["read","write","notify"]}');
  }

  initDeviceActions() {
    //no actions
  }

  initDeviceEvents() {
    //no events
  }


  initDeviceAccessory(uuid, config, api, cachedDeviceInfo) {
    this.accessoryWrapper = new SmartmiCb1Accessory(this.getName(), this, uuid, config, api, this.logger);
    this.updateAccessoryInformationService(cachedDeviceInfo);
    this._logPropsToMonitor('Final');
  }

  // CB1 exposes its humidity limit via legacy miIO, outside its MIoT spec.
  supportsTargetHumidity() {
    return true;
  }

  targetHumidityRange() {
    return TARGET_HUMIDITY_RANGE;
  }

  normalizeHomeKitTargetHumidity(value) {
    if (!Number.isFinite(value)) return value;
    const [min, max, step] = TARGET_HUMIDITY_RANGE;
    const preset = min + Math.round((value - min) / step) * step;
    return Math.max(min, Math.min(max, preset));
  }

  getTargetHumidity() {
    return this.targetHumidity;
  }

  getTargetHumiditySafe() {
    return this.getTargetHumidity();
  }

  async readTargetHumiditySafe() {
    if (this.targetHumidity === undefined) {
      await this.pollTargetHumidity();
    }
    return this.targetHumidity;
  }

  initialPropertyFetchDone() {
    super.initialPropertyFetchDone();
    return this.pollTargetHumidity();
  }

  allPropertiesUpdated() {
    return this.pollTargetHumidity();
  }

  deviceDisconnected() {
    this.targetHumidity = undefined;
  }

  pollTargetHumidity() {
    if (this.targetHumidityOperation) return this.targetHumidityOperation;

    return this.queueTargetHumidityOperation(async () => {
      try {
        const response = await this.executeMethod('get_prop', ['limit_hum']);
        const raw = Array.isArray(response) && response.length === 1 ? response[0] : undefined;
        const value = typeof raw === 'string' ? Number(raw) : raw;
        if (!isTargetHumidity(value)) throw new Error('Invalid limit_hum response');
        this.updateTargetHumidity(value);
      } catch (error) {
        this.updateTargetHumidity(undefined);
        this.logger.debug(`Could not read the CB1 humidity limit: ${error.message}`);
      }
    });
  }

  async setTargetHumidity(value) {
    if (!isTargetHumidity(value)) throw new RangeError('CB1 requires a humidity limit of 30–80% in steps of 10%');
    return this.queueTargetHumidityOperation(async () => {
      const response = await this.executeMethod('set_limit_hum', [value]);
      if (!Array.isArray(response) || response.length !== 1 || response[0] !== 'ok') {
        throw new Error('CB1 did not acknowledge set_limit_hum');
      }
      this.updateTargetHumidity(value);
    });
  }

  setTargetHumiditySafe(value) {
    return this.setTargetHumidity(value);
  }

  // Preserve command order when HomeKit writes during a poll or sends several setpoints.
  queueTargetHumidityOperation(operation) {
    const previous = this.targetHumidityOperation || Promise.resolve();
    const next = previous.then(operation, operation);
    this.targetHumidityOperation = next;
    return next.finally(() => {
      if (this.targetHumidityOperation === next) this.targetHumidityOperation = undefined;
    });
  }

  updateTargetHumidity(value) {
    if (this.isConnected() && this.targetHumidity !== value) {
      this.targetHumidity = value;
      this.updateAccessoryStatus();
    }
  }


}

module.exports = ZhimiHumidifierCb1;
