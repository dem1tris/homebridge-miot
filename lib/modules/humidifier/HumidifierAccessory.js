let Service, Characteristic, Accessory, HapStatusError, HAPStatus;
const BaseAccessory = require('../../base/BaseAccessory.js');
const Constants = require('../../constants/Constants.js');
const DevTypes = require('../../constants/DevTypes.js');


class HumidifierAccessory extends BaseAccessory {
  constructor(name, device, uuid, config, api, logger) {

    Service = api.hap.Service;
    Characteristic = api.hap.Characteristic;
    Accessory = api.platformAccessory;
    HapStatusError = api.hap.HapStatusError;
    HAPStatus = api.hap.HAPStatus;

    super(name, device, uuid, config, api, logger);
    this.pendingWrite = Promise.resolve();
  }


  /*----------========== INIT ==========----------*/

  initAccessoryObject() {
    this.fanLevelControl = this.getConfigValue('fanLevelControl', false);
    this.screenControl = this.getConfigValue('screenControl', true);
    super.initAccessoryObject();
  }


  /*----------========== ACCESSORY INFO ==========----------*/

  getAccessoryType() {
    return DevTypes.HUMIDIFIER;
  }


  /*----------========== INIT ACCESSORIES ==========----------*/

  initAccessories(name, uuid) {
    return [new Accessory(name, uuid, this.api.hap.Categories.AIR_HUMIDIFIER)];
  }


  /*----------========== SETUP SERVICES ==========----------*/

  setupMainAccessoryService() {
    this.humidifierService = new Service.HumidifierDehumidifier(this.getName(), 'humidifierService');

    this.humidifierService.getCharacteristic(Characteristic.Active)
      .onGet(this.getHumidifierActiveState.bind(this))
      .onSet(this.setHumidifierActiveState.bind(this));

    this.humidifierService
      .getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState)
      .onGet(this.getCurrentHumidifierDehumidifierState.bind(this))
      .setProps({
        maxValue: Characteristic.CurrentHumidifierDehumidifierState.HUMIDIFYING,
        validValues: [
          Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
          Characteristic.CurrentHumidifierDehumidifierState.IDLE,
          Characteristic.CurrentHumidifierDehumidifierState.HUMIDIFYING,
        ],
      });

    this.humidifierService
      .getCharacteristic(Characteristic.TargetHumidifierDehumidifierState)
      .onGet(this.getTargetHumidifierDehumidifierState.bind(this))
      .onSet(this.setTargetHumidifierDehumidifierState.bind(this))
      .setProps({
        minValue: Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER,
        maxValue: Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER,
        validValues: [
          Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
        ],
      });

    this.addCurrentRelativeHumidityCharacteristic(this.humidifierService);

    if (this.getDevice().supportsTargetHumidity()) {
      // Home scales the tile against the advertised range. Keep 0–100 for absolute percentages.
      this.targetHumidity = this.humidifierService.getCharacteristic(Characteristic.RelativeHumidityHumidifierThreshold)
        .setProps({ minStep: this.getDevice().targetHumidityStepVal() })
        .onGet(this.getRelativeHumidityHumidifierThreshold.bind(this))
        .onSet(this.setRelativeHumidityHumidifierThreshold.bind(this));
    }

    this.addRotationSpeedCharacteristic(this.humidifierService);

    if (this.getDevice().supportsWaterStatusReporting()) {
      this.humidifierService
        .getCharacteristic(Characteristic.WaterLevel)
        .onGet(this.getWaterLevel.bind(this));
    }

    this.addLockPhysicalControlsCharacteristic(this.humidifierService);

    this.addAccessoryService(this.humidifierService);
  }

  setupAdditionalAccessoryServices() {
    if (this.fanLevelControl) this.prepareFanLevelControlServices();
    if (this.screenControl) this.prepareScreenControlService();
    super.setupAdditionalAccessoryServices(); // make sure we call super
  }


  /*----------========== CREATE ADDITIONAL SERVICES ==========----------*/


  /*----------========== HOMEBRIDGE STATE SETTERS/GETTERS ==========----------*/

  getHumidifierActiveState() {
    if (this.isMiotDeviceConnected()) {
      return this.getDevice().isOn() ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;
    }
    return Characteristic.Active.INACTIVE;
  }

  setHumidifierActiveState(state) {
    return this.setHumidifierState({ power: state === Characteristic.Active.ACTIVE });
  }

  setHumidifierState({ power, level }) {
    // HAP dispatches one request synchronously. A saved mode must not undo Off.
    if (!this.writeBatch) {
      this.writeBatch = {};
      queueMicrotask(() => { this.writeBatch = undefined; });
    }
    const batch = this.writeBatch;
    if (power === false) batch.off = true;
    if (level !== undefined) batch.level = level;

    const write = this.pendingWrite.then(() => {
      if (!batch.off) return this.applyHumidifierState(power, level);
      // Share a single shutdown across both services, regardless of characteristic order.
      batch.shutdown ??= this.applyHumidifierState(false, batch.level).finally(() => {
        // HomeKit caches the submitted speed after onSet. Refresh the off display afterwards.
        setImmediate(() => this.updateAccessoryStatus());
      });
      return batch.shutdown;
    });
    this.pendingWrite = write.catch(() => {});
    return write;
  }

  async applyHumidifierState(power, level) {
    if (!this.isMiotDeviceConnected()) throw this.unavailable();
    const device = this.getDevice();
    if (power === true) await this.applyPower(true);
    try {
      if (level !== undefined) {
        await device.setFanLevel(level);
        if (device.getFanLevel() !== level) throw this.unavailable();
      }
    } finally {
      // Save the level before shutdown. A failed speed change must never prevent Off.
      if (power === false) await this.applyPower(false);
      this.updateAccessoryStatus();
    }
  }

  async applyPower(power) {
    const device = this.getDevice();
    await device.setOn(power);
    // MiOT logs failed writes without rejecting. Verify the acknowledged property value.
    if (device.isOn() !== power) throw this.unavailable();
  }

  getCurrentHumidifierDehumidifierState() {
    const state = Characteristic.CurrentHumidifierDehumidifierState;
    if (!this.isMiotDeviceConnected() || !this.getDevice().isOn()) return state.INACTIVE;
    return this.getDevice().isHumidifying() ? state.HUMIDIFYING : state.IDLE;
  }

  getTargetHumidifierDehumidifierState() {
    return Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER;
  }

  setTargetHumidifierDehumidifierState(state) {
    if (state !== this.getTargetHumidifierDehumidifierState()) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    return this.setHumidifierActiveState(Characteristic.Active.ACTIVE);
  }

  async getRelativeHumidityHumidifierThreshold() {
    if (!this.isMiotDeviceConnected()) throw this.unavailable();
    return this.requireReading(await this.getDevice().readTargetHumiditySafe());
  }

  async setRelativeHumidityHumidifierThreshold(humidity) {
    if (!this.isMiotDeviceConnected()) throw this.unavailable();
    const device = this.getDevice();
    const preset = device.normalizeTargetHumidity(humidity);
    try {
      await device.setTargetHumidity(preset);
    } catch (error) {
      this.logger.debug(`Could not set target humidity: ${error.message}`);
      throw this.unavailable();
    }
    if (device.getTargetHumiditySafe() !== preset) throw this.unavailable();

    // HAP caches the requested value after onSet. Send the latest confirmed preset afterwards.
    if (preset === humidity) return;
    setImmediate(() => {
      const confirmed = device.getTargetHumiditySafe();
      if (this.isMiotDeviceConnected() && Number.isFinite(confirmed)) this.targetHumidity.sendEventNotification(confirmed);
    });
  }

  unavailable() {
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  requireReading(value) {
    if (!Number.isFinite(value)) throw this.unavailable();
    return value;
  }

  getWaterLevel() {
    if (this.isMiotDeviceConnected()) {
      return this.getDevice().getWaterLevelPercentage();
    }
    return 0;
  }


  // ----- additional services


  /*----------========== STATUS ==========----------*/

  updateAccessoryStatus() {
    if (this.humidifierService) this.humidifierService.getCharacteristic(Characteristic.Active).updateValue(this.getHumidifierActiveState());
    if (this.humidifierService) this.humidifierService.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState).updateValue(this.getCurrentHumidifierDehumidifierState());
    if (this.humidifierService) this.humidifierService.getCharacteristic(Characteristic.TargetHumidifierDehumidifierState).updateValue(this.getTargetHumidifierDehumidifierState());
    if (this.targetHumidity) {
      const value = this.isMiotDeviceConnected() ? this.getDevice().getTargetHumiditySafe() : undefined;
      this.targetHumidity.updateValue(value ?? this.unavailable());
    }
    if (this.humidifierService && this.getDevice().supportsWaterStatusReporting()) this.humidifierService.getCharacteristic(Characteristic.WaterLevel).updateValue(this.getWaterLevel());

    super.updateAccessoryStatus();
  }


  /*----------========== MULTI-SWITCH SERVICE HELPERS ==========----------*/


  /*----------========== GETTERS ==========----------*/


  /*----------========== PROPERTY WRAPPERS ==========----------*/


  /*----------========== PROPERTY HELPERS ==========----------*/


  /*----------========== HELPERS ==========----------*/


}


module.exports = HumidifierAccessory;
