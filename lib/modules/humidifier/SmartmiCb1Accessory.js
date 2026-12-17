const HumidifierAccessory = require('./HumidifierAccessory.js');

// Reserve 0% for Off on the separate slider. The built-in slider keeps 0% for Auto.
const SPEEDS = [25, 50, 75, 100];

class SmartmiCb1Accessory extends HumidifierAccessory {
  prepareFanLevelControlServices() {
    const { Service, Characteristic } = this.api.hap;
    const fan = new Service.Fanv2(this.sanitizeName('Fan Level'), 'smartmiFanSpeed');
    this.setServiceConfiguredName(fan, 'Fan Level');
    this.fanActive = fan.getCharacteristic(Characteristic.Active)
      .onGet(() => this.requireReading(this.fanState().active))
      .onSet(this.setHumidifierActiveState.bind(this));
    this.fanSpeed = fan.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minStep: 25 })
      .onGet(() => this.requireReading(this.fanState().speed))
      .onSet(this.setFanSpeed.bind(this));
    this.addAccessoryService(fan);
  }

  fanState() {
    if (!this.isMiotDeviceConnected() || typeof this.getDevice().isOn() !== 'boolean') return {};
    const active = this.getHumidifierActiveState();
    return { active, speed: active ? SPEEDS[this.getDevice().getFanLevel()] : 0 };
  }

  updateAccessoryStatus() {
    super.updateAccessoryStatus();
    if (!this.fanActive) return;
    const { active, speed } = this.fanState();
    this.fanActive.updateValue(active ?? this.unavailable());
    this.fanSpeed.updateValue(speed ?? this.unavailable());
  }

  // Bypass the built-in debounce so a delayed write can't undo a newer fan command.
  setRotationSpeed(percent) {
    return this.setHumidifierState({ level: this.getDevice().convertRotationSpeedToFanLevel(percent) });
  }

  setFanSpeed(percent) {
    if (percent === 0) return this.setHumidifierState({ power: false });
    const level = SPEEDS.indexOf(percent);
    if (level < 0) throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    return this.setHumidifierState({ power: true, level });
  }
}

module.exports = SmartmiCb1Accessory;
