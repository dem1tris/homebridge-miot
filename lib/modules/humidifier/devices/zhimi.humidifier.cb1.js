const HumidifierDevice = require('../HumidifierDevice.js');
const SmartmiCb1Accessory = require('../SmartmiCb1Accessory.js');

const STATUS_FIELDS = ['power', 'mode', 'depth', 'humidity', 'temperature', 'buzzer', 'child_lock', 'limit_hum'];
const MODES = ['auto', 'silent', 'medium', 'high'];

const WRITE_METHODS = {
  'humidifier:on': 'set_power',
  'humidifier:fan-level': 'set_mode',
  'alarm:alarm': 'set_buzzer',
  'physical-controls-locked:physical-controls-locked': 'set_child_lock'
};

function reading({ siid, piid }, value) {
  return { siid, piid, value };
}

class ZhimiHumidifierCb1 extends HumidifierDevice {
  constructor(miotDevice, name, logger) {
    super(miotDevice, name, logger);
    this.pendingSetting = Promise.resolve();
  }


  // A single property also works on older firmware.
  static localStatus = {
    method: 'get_prop', params: ['power'], propertyChunkSize: 1,
    valid: reply => Array.isArray(reply) && ['on', 'off'].includes(reply[0])
  };

  /*----------========== DEVICE INFO ==========----------*/

  getDeviceName() {
    return 'Smartmi Air Humidifier 2';
  }

  getMiotSpecUrl() {
    return 'https://miot-spec.org/miot-spec-v2/instance?type=urn:miot-spec-v2:device:humidifier:0000A00E:zhimi-cb1:1';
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
    this._failReadsWhileDisconnected(api);
    this.updateAccessoryInformationService(cachedDeviceInfo);
    this._logPropsToMonitor('Final');
  }

  // CB1 exposes the limit via legacy miIO, outside its MIoT spec.
  supportsTargetHumidity() { return true; }
  targetHumidityRange() { return [30, 80, 10]; }

  getTargetHumidity() { return this.targetHumidity; }

  deviceSpecificSetup() {
    this.getMiotDevice().setPropertyReader(async () => {
      try {
        const values = await this.readStatus();
        this.offline = false;
        return values;
      } catch (error) {
        this.deviceDisconnected();
        this.updateAccessoryStatus();
        throw error;
      }
    });
  }

  isConnected() {
    return super.isConnected() && !this.offline;
  }

  deviceDisconnected() {
    this.offline = true;
    this.targetHumidity = undefined;
  }

  getWaterLevelPercentage() {
    // Full at 120, overfilled at 125, tank detached at 127.
    const depth = this.getWaterLevel();
    return depth > 125 ? 0 : Math.min(100, Math.round(depth * 100 / 120));
  }

  async readStatus() {
    // One get_prop by default. Older firmware may need propertyChunkSize: 1.
    const size = this.getMiotDevice().getAllPropRequestChunkSize();
    const values = [];
    for (let i = 0; i < STATUS_FIELDS.length; i += size) {
      const fields = STATUS_FIELDS.slice(i, i + size);
      const chunk = await this.executeMethod('get_prop', fields);
      if (!Array.isArray(chunk) || chunk.length !== fields.length) throw new Error('Incomplete CB1 get_prop response');
      values.push(...chunk);
    }
    const [power, mode, depth, humidity, temperature, buzzer, lock, limit] = values;
    const level = MODES.indexOf(mode);
    if (level < 0 || ![power, buzzer, lock].every(v => v === 'on' || v === 'off') ||
        ![depth, humidity, temperature].every(Number.isFinite)) {
      throw new Error('Invalid CB1 get_prop response');
    }
    this.targetHumidity = this.isPreset(Number(limit)) ? Number(limit) : undefined;
    return [
      reading(this.onProp(), power === 'on'),
      reading(this.fanLevelProp(), level),
      reading(this.waterLevelProp(), depth),
      reading(this.relativeHumidityProp(), humidity),
      reading(this.temperatureProp(), temperature),
      reading(this.alarmProp(), buzzer === 'on'),
      reading(this.physicalControlsLockedProp(), lock === 'on')
    ];
  }

  isPreset(value) {
    return Number.isFinite(value) && value === this.normalizeTargetHumidity(value);
  }

  async writePropertyValue(prop, value) {
    const method = WRITE_METHODS[prop.getName()];
    if (!method || this.getMiotDevice().shouldUseMiCloud()) return super.writePropertyValue(prop, value);
    const param = prop === this.fanLevelProp() ? MODES[value] : (value ? 'on' : 'off');
    const result = await this.sendSetting(method, param);
    this.getMiotDevice().updatePropertyValues([reading(prop, value)]);
    return result;
  }

  async sendSetting(method, param) {
    // The original level switches submit power and mode together. CB1 can reject mode while off.
    const command = this.pendingSetting.then(() => this.executeMethod(method, [param]));
    this.pendingSetting = command.catch(() => {});
    const result = await command;
    if (!Array.isArray(result) || result[0] !== 'ok') throw new Error(`CB1 did not acknowledge ${method}`);
    return result;
  }

  // Protocol writes must be exact. Only HomeKit requests may be rounded.
  async setTargetHumidity(value) {
    if (!this.isPreset(value)) throw new RangeError('CB1 requires a humidity limit of 30–80% in steps of 10%');
    await this.sendSetting('set_limit_hum', value);
    this.targetHumidity = value;
    this.updateAccessoryStatus();
  }
}

module.exports = ZhimiHumidifierCb1;
