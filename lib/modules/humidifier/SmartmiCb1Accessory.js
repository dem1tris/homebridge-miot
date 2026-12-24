const Constants = require('../../constants/Constants.js');
const HumidifierAccessory = require('./HumidifierAccessory.js');

// Reserve 0% for Off on the separate slider. The built-in slider keeps 0% for Auto.
const FAN_STEP = 25;

class SmartmiCb1Accessory extends HumidifierAccessory {
  prepareFanLevelControlServices() {
    if (!this.getConfigValue('fanLevelSlider', false)) return super.prepareFanLevelControlServices();

    const { Service, Characteristic } = this.api.hap;
    const fan = new Service.Fanv2(this.sanitizeName('Fan Level'), 'smartmiFanSpeed');
    this.setServiceConfiguredName(fan, 'Fan Level');
    this.fanActive = this.bindActive(fan);
    this.fanSpeed = fan.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minStep: FAN_STEP })
      .onGet(() => this.requireReading(this.getFanSpeed()))
      .onSet(this.setFanSpeed.bind(this));
    this.addAccessoryService(fan);
  }

  getFanSpeed() {
    const active = this.getHumidifierActiveState();
    if (active !== this.api.hap.Characteristic.Active.ACTIVE) return active;
    const percent = this.getRotationSpeed();
    return Number.isFinite(percent) ? percent + FAN_STEP : undefined;
  }

  updateAccessoryStatus() {
    super.updateAccessoryStatus();
    if (!this.fanActive) return;
    this.fanActive.updateValue(this.getHumidifierActiveState() ?? this.unavailable());
    this.fanSpeed.updateValue(this.getFanSpeed() ?? this.unavailable());
  }

  setRotationSpeed(percent) {
    return this.setFanLevel(this.getDevice().convertRotationSpeedToFanLevel(percent), false);
  }

  setFanSpeed(percent) {
    const { Characteristic, HapStatusError, HAPStatus } = this.api.hap;
    if (percent === 0) return this.setHumidifierActiveState(Characteristic.Active.INACTIVE);
    const level = percent / FAN_STEP - 1;
    if (!Number.isInteger(level) || level < 0 || level > 3) throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    return this.setFanLevel(level, true);
  }

  // Both sliders write the same property. Only send the last choice after the drag.
  setFanLevel(level, turnOn) {
    if (!this.isMiotDeviceConnected()) throw this.unavailable();
    const speed = this.pendingSpeed ??= Promise.withResolvers();
    speed.level = level;
    speed.turnOn = turnOn;
    clearTimeout(speed.timer);
    speed.timer = setTimeout(() => this.flushSpeed(), Constants.SLIDER_DEBOUNCE);
    return speed.promise;
  }

  flushSpeed() {
    const speed = this.pendingSpeed;
    this.pendingSpeed = undefined;
    clearTimeout(speed.timer);
    speed.resolve(this.enqueueWrite(async () => {
      const device = this.getDevice();
      if (speed.turnOn && !speed.explicitPower) await this.writeProperty(device.onProp(), true);
      await this.writeProperty(device.fanLevelProp(), speed.level);
      // HAP caches each requested percentage when its setter resolves. Reconcile both sliders once.
      setImmediate(() => this.getDevice().updateAccessoryStatus());
    }));
  }

  writePower(on) {
    if (!this.pendingSpeed) return super.writePower(on);
    // An explicit power command takes precedence for the whole drag.
    this.pendingSpeed.explicitPower = true;
    if (on) return super.writePower(true);
    // Save the speed before Off, even if the power cache already says Off.
    this.flushSpeed();
    return super.writePower(false, true);
  }
}

module.exports = SmartmiCb1Accessory;
