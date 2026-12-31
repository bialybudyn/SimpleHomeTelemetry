/**
 * Dodatek do Zigbee2MQTT: ustawienie „SwitchActions” przycisku SONOFF SNZB-01P (oprogramowanie od 2.2.2).
 * Określa, co wysyła pojedyncze kliknięcie wprost do lampy połączonej w sieci Zigbee (bind).
 * Bierze wbudowaną definicję przycisku i tylko coś do niej dokłada, więc kliknięcia i bateria działają jak dotąd.
 *
 * Instalacja: skopiuj do /opt/zigbee2mqtt/data/external_converters/ (albo bridge/request/converter/save).
 * Usuń, gdy Zigbee2MQTT sam zacznie podawać to ustawienie.
 */
const m = require('zigbee-herdsman-converters/lib/modernExtend');
const {definitions} = require('zigbee-herdsman-converters/devices/sonoff');

const base = definitions.find((d) => d.zigbeeModel?.includes('SNZB-01P'));

const switchActions = m.enumLookup({
    name: 'switch_actions',
    lookup: {on_off: 0, off_on: 1, toggle: 2},
    cluster: 'genOnOffSwitchCfg',
    attribute: 'switchActions',
    description: 'Command sent by a single press to directly bound devices',
    entityCategory: 'config',
});
const items = switchActions.exposes;
// Starsze oprogramowanie nie ma tego klastra — wtedy ustawienia nie pokazujemy
switchActions.exposes = [(device) => (!device?.getEndpoint || device.getEndpoint(1)?.supportsInputCluster('genOnOffSwitchCfg') ? items : [])];

module.exports = {
    ...base,
    extend: [
        ...base.extend,
        switchActions,
        // Od 2.2.2 przycisk podaje zasilanie „Unknown”; bez tego panel nie wiedziałby, że to urządzenie na baterii
        m.forcePowerSource({powerSource: 'Battery'}),
    ],
};
