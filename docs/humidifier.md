## Humidifier

### Humidifier specific configuration fields
- `screenControl` [optional]
Whether the screen service is enabled. This allows to turn on/off the device screen and control brightness. **Default: true**
- `fanLevelControl` [optional]
Set `fanLevelControl` to `true` to show separate fan controls. The default is `false`.

### Smartmi Air Humidifier 2 (`zhimi.humidifier.cb1`)

You can set the target humidity in Apple Home from 30% to 80% in steps of 10%. The plugin rounds other values to the nearest supported setting.

With `fanLevelControl` enabled, the Fan Level slider controls all four modes. Set it to 25% for Auto or to 50%, 75% or 100% for levels 1, 2 or 3. Setting it to 0% turns off the humidifier.

If Apple Home sends a speed and an Off command together, the plugin writes the speed before switching off. If the humidifier is already off, the plugin sends only the speed change.
