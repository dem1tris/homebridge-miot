const HumidifierAccessory = require('./HumidifierAccessory.js');

// CB1 has four fan modes while powered. Reserve zero on the fan slider for power off.
const SPEEDS = [25, 50, 75, 100];

class SmartmiCb1Accessory extends HumidifierAccessory {
  setupMainAccessoryService() {
    super.setupMainAccessoryService();
    this.pendingWrite = Promise.resolve();
    const C = this.api.hap.Characteristic;
    this.humidifierService.getCharacteristic(C.TargetHumidifierDehumidifierState)
      .setProps({ minValue: C.TargetHumidifierDehumidifierState.HUMIDIFIER });

    // Home scales the tile against the advertised range. Keep 0–100 so that
    // the tile and the open control show the same humidity percentage.
    this.targetHumidity = this.humidifierService.getCharacteristic(C.RelativeHumidityHumidifierThreshold)
      .setProps({ minStep: this.getDevice().targetHumidityStepVal() })
      .onGet(async () => {
        if (!this.isMiotDeviceConnected()) throw this.unavailable();
        const value = await this.getDevice().readTargetHumiditySafe();
        if (!Number.isFinite(value)) throw this.unavailable();
        return value;
      });
  }

  prepareFanLevelControlServices() {
    const { Service, Characteristic } = this.api.hap;
    const fan = new Service.Fanv2(this.sanitizeName('Fan Level'), 'smartmiFanSpeed');
    this.setServiceConfiguredName(fan, 'Fan Level');
    this.fanActive = fan.getCharacteristic(Characteristic.Active)
      .onGet(() => this.requireReading(this.activeValue()))
      .onSet(this.setHumidifierActiveState.bind(this));
    this.fanSpeed = fan.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: 25 })
      .onGet(() => this.requireReading(this.speedValue()))
      .onSet(this.setFanSpeed.bind(this));
    this.addAccessoryService(fan);
  }

  unavailable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  requireReading(value) {
    if (value === undefined) throw this.unavailable();
    return value;
  }

  activeValue() {
    if (!this.isMiotDeviceConnected()) return undefined;
    const power = this.getDevice().isOn();
    return typeof power === 'boolean' ? Number(power) : undefined;
  }

  speedValue() {
    const active = this.activeValue();
    if (active !== 1) return active;
    return SPEEDS[this.getDevice().getFanLevel()];
  }

  getCurrentHumidifierDehumidifierState() {
    if (!this.getDevice().isOn()) return this.api.hap.Characteristic.CurrentHumidifierDehumidifierState.INACTIVE;
    return super.getCurrentHumidifierDehumidifierState();
  }

  // The parent also calls this synchronously when publishing a poll result.
  getRelativeHumidityHumidifierThreshold() {
    const value = this.getDevice().getTargetHumiditySafe();
    return this.isMiotDeviceConnected() && Number.isFinite(value) ? value : this.unavailable();
  }

  async setRelativeHumidityHumidifierThreshold(humidity) {
    if (!this.isMiotDeviceConnected()) throw this.unavailable();
    const device = this.getDevice();
    const preset = device.normalizeHomeKitTargetHumidity(humidity);
    try {
      await device.setTargetHumiditySafe(preset);
    } catch (error) {
      this.logger.debug(`Could not set the CB1 humidity limit: ${error.message}`);
      throw this.unavailable();
    }
    if (preset !== humidity) {
      // HAP caches the requested value after onSet resolves. Publish the last confirmed preset afterwards.
      setImmediate(() => {
        const confirmed = device.getTargetHumiditySafe();
        if (this.isMiotDeviceConnected() && Number.isFinite(confirmed)) {
          this.targetHumidity.sendEventNotification(confirmed);
        }
      });
    }
  }

  updateAccessoryStatus() {
    super.updateAccessoryStatus();
    if (this.fanActive) {
      this.fanActive.updateValue(this.activeValue() ?? this.unavailable());
      this.fanSpeed.updateValue(this.speedValue() ?? this.unavailable());
    }
  }

  // Home can send Off together with a saved mode or speed. HAP dispatches
  // those setters synchronously, in either order. Off wins for that batch.
  enqueueWrite(operation, turningOff = false) {
    if (!this.writeBatch) {
      this.writeBatch = { turningOff: false };
      queueMicrotask(() => { this.writeBatch = undefined; });
    }
    const batch = this.writeBatch;
    if (turningOff) batch.turningOff = true;
    const write = this.pendingWrite.then(async () => {
      if (!this.isMiotDeviceConnected()) throw this.unavailable();
      if (batch.turningOff && !turningOff) {
        setImmediate(() => this.updateAccessoryStatus());
        return;
      }
      await operation();
      this.updateAccessoryStatus();
    });
    this.pendingWrite = write.catch(() => {});
    return write;
  }

  async applyPower(power) {
    await this.getDevice().setOn(power);
    if (this.getDevice().isOn() !== power) throw this.unavailable();
  }

  setHumidifierActiveState(state) {
    const power = state === this.api.hap.Characteristic.Active.ACTIVE;
    return this.enqueueWrite(() => this.applyPower(power), !power);
  }

  setTargetHumidifierDehumidifierState(state) {
    const { Characteristic, HapStatusError, HAPStatus } = this.api.hap;
    if (state !== Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    return this.setHumidifierActiveState(Characteristic.Active.ACTIVE);
  }

  async applyFanLevel(level) {
    await this.getDevice().setFanLevel(level);
    if (this.getDevice().getFanLevel() !== level) throw this.unavailable();
  }

  // Keep the humidifier's original scale (0% means Auto). Its delayed
  // setter could otherwise overwrite a newer request from the fan slider.
  setRotationSpeed(percent) {
    const level = this.getDevice().convertRotationSpeedToFanLevel(percent);
    return this.enqueueWrite(() => this.applyFanLevel(level));
  }

  setFanSpeed(percent) {
    if (percent === 0) return this.setHumidifierActiveState(this.api.hap.Characteristic.Active.INACTIVE);
    const level = SPEEDS.indexOf(percent);
    if (level === -1) {
      const { HapStatusError, HAPStatus } = this.api.hap;
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    return this.enqueueWrite(async () => {
      await this.applyPower(true);
      await this.applyFanLevel(level);
    });
  }
}

module.exports = SmartmiCb1Accessory;
