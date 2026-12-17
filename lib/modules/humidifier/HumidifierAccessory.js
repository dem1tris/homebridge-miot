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

    this.bindActive(this.humidifierService);

    this.humidifierService
      .getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState)
      .onGet(() => this.requireReading(this.getCurrentHumidifierDehumidifierState()))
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
    this.rotationSpeedCharacteristic?.onGet(() => this.requireReading(this.getRotationSpeed()));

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

  bindActive(service) {
    return service.getCharacteristic(Characteristic.Active)
      .onGet(() => this.requireReading(this.getHumidifierActiveState()))
      .onSet(this.setHumidifierActiveState.bind(this));
  }

  getHumidifierActiveState() {
    const device = this.getDevice();
    if (!this.isMiotDeviceConnected() || device.onProp()?.isValueInitial) return undefined;
    const power = device.isOn();
    return typeof power === 'boolean' ? Number(power) : undefined;
  }

  getRotationSpeed() {
    const device = this.getDevice();
    const prop = device.speedLevelProp() || device.fanLevelProp();
    // BaseAccessory also passes this value directly to updateValue during a poll.
    if (!this.isMiotDeviceConnected() || !prop || prop.isValueInitial) return this.unavailable();
    const value = prop.getValue();
    if (!Number.isFinite(value) || (prop.hasValueList() && !prop.getValueList().some(entry => entry.value === value))) {
      return this.unavailable();
    }
    return super.getRotationSpeed();
  }

  enqueueWrite(operation) {
    const write = this.pendingWrite.then(operation);
    this.pendingWrite = write.catch(() => {});
    return write;
  }

  async setHumidifierActiveState(state) {
    // Home can send Active and a saved mode together. All HAP setters run
    // synchronously, so wait one microtask and send a single power command.
    const on = state === Characteristic.Active.ACTIVE;
    const request = this.powerRequest ??= { on };
    if (!on) request.on = false;
    await Promise.resolve();
    this.powerRequest = undefined;
    if (on !== request.on) return;
    request.result ??= this.writePower(on);
    return request.result;
  }

  writePower(on, force = false) {
    return this.enqueueWrite(() => this.writeProperty(this.getDevice().onProp(), on, force));
  }

  async writeProperty(prop, value, force = false) {
    if (!this.isMiotDeviceConnected() || !prop) throw this.unavailable();
    if (!force && !prop.isValueInitial && prop.getValue() === value) return;
    // MiotDevice updates the cache and emits a status event only on success.
    const result = await this.getDevice().getMiotDevice().setProperty(prop, value);
    if (!result) throw this.unavailable();
  }

  getCurrentHumidifierDehumidifierState() {
    const state = Characteristic.CurrentHumidifierDehumidifierState;
    const active = this.getHumidifierActiveState();
    if (active === undefined) return undefined;
    if (!active) return state.INACTIVE;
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
    try {
      await device.setTargetHumiditySafe(humidity);
    } catch (error) {
      this.logger.debug(`Could not set target humidity: ${error.message}`);
      throw this.unavailable();
    }
    // HAP caches the requested percentage after onSet. Send the confirmed preset afterwards.
    if (device.getTargetHumiditySafe() === humidity) return;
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
    if (this.humidifierService) this.humidifierService.getCharacteristic(Characteristic.Active).updateValue(this.getHumidifierActiveState() ?? this.unavailable());
    if (this.humidifierService) this.humidifierService.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState).updateValue(this.getCurrentHumidifierDehumidifierState() ?? this.unavailable());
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
