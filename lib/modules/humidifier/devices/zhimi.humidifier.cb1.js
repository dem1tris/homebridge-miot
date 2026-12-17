const HumidifierDevice = require('../HumidifierDevice.js');
const SmartmiCb1Accessory = require('../SmartmiCb1Accessory.js');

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

  // CB1 exposes the limit via legacy miIO, outside its MIoT spec.
  supportsTargetHumidity() { return true; }
  targetHumidityRange() { return [30, 80, 10]; }

  // Protocol writes must be exact. Only HomeKit requests may be rounded.
  getTargetHumidity() { return this.targetHumidity; }
  setTargetHumiditySafe(value) { return this.setTargetHumidity(value); }

  async readTargetHumiditySafe() {
    if (this.targetHumidity === undefined) await this.allPropertiesUpdated();
    return this.targetHumidity;
  }

  initialPropertyFetchDone() {
    super.initialPropertyFetchDone();
    return this.allPropertiesUpdated();
  }

  deviceDisconnected() {
    this.targetHumidity = undefined;
  }

  allPropertiesUpdated() {
    if (this.pendingHumidity) return this.pendingHumidity;
    return this.queueHumidity(async () => {
      try {
        const raw = await this.humidityCommand('get_prop', 'limit_hum');
        const value = typeof raw === 'string' ? Number(raw) : raw;
        if (!this.isPreset(value)) throw new Error('Invalid limit_hum response');
        return value;
      } catch (error) {
        this.logger.debug(`Could not read the CB1 humidity limit: ${error.message}`);
        return undefined;
      }
    });
  }

  isPreset(value) {
    return Number.isFinite(value) && value === this.normalizeTargetHumidity(value);
  }

  async setTargetHumidity(value) {
    if (!this.isPreset(value)) throw new RangeError('CB1 requires a humidity limit of 30–80% in steps of 10%');
    return this.queueHumidity(async () => {
      const ack = await this.humidityCommand('set_limit_hum', value);
      if (ack !== 'ok') throw new Error('CB1 did not acknowledge set_limit_hum');
      return value;
    });
  }

  async humidityCommand(method, param) {
    const response = await this.executeMethod(method, [param]);
    if (!Array.isArray(response) || response.length !== 1) throw new Error(`Invalid ${method} response`);
    return response[0];
  }

  // Polls share the pending operation. Writes wait their turn even after a failed command.
  queueHumidity(operation) {
    const previous = this.pendingHumidity ?? Promise.resolve();
    const next = previous.then(async () => {
      const value = await operation();
      if (this.isConnected() && this.targetHumidity !== value) {
        this.targetHumidity = value;
        this.updateAccessoryStatus();
      }
    });
    const pending = next.catch(() => {});
    this.pendingHumidity = pending;
    return next.finally(() => {
      if (this.pendingHumidity === pending) this.pendingHumidity = undefined;
    });
  }
}

module.exports = ZhimiHumidifierCb1;
