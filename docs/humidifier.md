## Humidifier

The Smartmi CB1 (`zhimi.humidifier.cb1`) uses local miIO (`get_prop`) by default. The LAN test checks MIoT (`get_properties`) and may suggest MiCloud even when local control works.
If your firmware only answers single-property requests, set `propertyChunkSize` to `1`. To keep using MiCloud, set `micloud.forceMiCloud` to `true` for that device.

### Humidifier specific configuration fields
- `screenControl` [optional]
Whether the screen service is enabled. This allows to turn on/off the device screen and control brightness. **Default: true**
- `fanLevelControl` [optional]
Show separate fan level switches. **Default: false**
- `fanLevelSlider` [optional, `zhimi.humidifier.cb1` only]
With `fanLevelControl` enabled, replace the four switches with a slider (0% off, 25% Auto, 50%/75%/100% for levels 1/2/3). **Default: false**
