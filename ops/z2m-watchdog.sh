#!/usr/bin/env bash
# SimpleHome — watchdog Zigbee2MQTT.
#
# Problem: koordynator Zigbee jest SIECIOWY (serial.port: tcp://host:port). Gdy łącze do
# niego padnie, Z2M zostaje z MARTWYM RADIEM, ale proces nadal żyje i gada z MQTT — więc
# systemd (Restart=always) tego nie łapie (nic nie crashuje). Tak było 2026-12-25: radio
# padło o 3:47 i stało tak ~6,5 h.
#
# Wykrycie: brak ŻYWEGO ruchu na tematach urządzeń (zigbee2mqtt/+ — NIE retained, bez
# bridge/*) MIMO osiągalnego koordynatora. Wtedy (po 2 cyklach, z cooldownem) restart usługi.
# Odpalany z timera co ~3 min. Log: journalctl -u z2m-watchdog.
set -o pipefail

UNIT=zigbee2mqtt.service
CONF=/opt/zigbee2mqtt/data/configuration.yaml
STATE_DIR=/run/simplehome-z2m-watchdog
FAIL_FILE="$STATE_DIR/fails"
LAST_RESTART_FILE="$STATE_DIR/last_restart"
PROBE_SECS=40          # ile czekać na żywą wiadomość urządzenia
FAILS_TO_RESTART=2     # tyle kolejnych cykli bez ruchu → restart
COOLDOWN_SECS=600      # nie restartuj częściej niż co 10 min
NTFY_URL=http://127.0.0.1:8090
NTFY_TOPIC=alarm
NTFY_TOKEN_FILE=/etc/simplehome/ntfy-token

log() { echo "z2m-watchdog: $*"; }
mkdir -p "$STATE_DIR" 2>/dev/null
reset_fails() { echo 0 > "$FAIL_FILE" 2>/dev/null || true; }
get_fails() { cat "$FAIL_FILE" 2>/dev/null || echo 0; }

command -v mosquitto_sub >/dev/null 2>&1 || { log "brak mosquitto_sub (pakiet mosquitto-clients) — nie mogę sprawdzić, pomijam."; exit 0; }

# Dane brokera MQTT z panel.env (sekrety zostają w zmiennych, nie wypisujemy ich).
MQTT_USER=""; MQTT_PASSWORD=""
[ -r /etc/simplehome/panel.env ] && { set -a; . /etc/simplehome/panel.env; set +a; }
AUTH=(-h 127.0.0.1)
[ -n "$MQTT_USER" ] && AUTH+=(-u "$MQTT_USER")
[ -n "$MQTT_PASSWORD" ] && AUTH+=(-P "$MQTT_PASSWORD")

# 1) Usługa aktywna? Jeśli nie — podniesie ją systemd (Restart=always), nie nasza rola.
if ! systemctl is-active --quiet "$UNIT"; then
  log "usługa $UNIT nieaktywna — zajmie się nią systemd (Restart=always)."
  reset_fails; exit 0
fi

# 2) Koordynator sieciowy osiągalny? (USB/local — brak tcp:// w configu — pomijamy ten krok.)
COORD=$(grep -oE 'tcp://[^[:space:]"]+' "$CONF" 2>/dev/null | head -1 | sed 's#tcp://##')
if [ -n "$COORD" ]; then
  COORD_HOST="${COORD%%:*}"; COORD_PORT="${COORD##*:}"
  if ! timeout 6 bash -c "exec 3<>/dev/tcp/$COORD_HOST/$COORD_PORT" 2>/dev/null; then
    log "koordynator $COORD_HOST:$COORD_PORT nieosiągalny — to problem sieci/urządzenia, nie restartuję Z2M."
    reset_fails; exit 0
  fi
fi

# 3) Broker + MQTT Z2M działają? bridge/state jest retained → przychodzi natychmiast.
#    Brak = problem brokera/uprawnień MQTT (nie radia) → nie restartujemy.
BSTATE=$(timeout 10 mosquitto_sub "${AUTH[@]}" -t 'zigbee2mqtt/bridge/state' -C 1 -W 8 2>/dev/null)
if [ -z "$BSTATE" ]; then
  log "brak odpowiedzi na bridge/state (broker/MQTT/uprawnienia?) — nie restartuję."
  reset_fails; exit 0
fi

# 4) Żywy ruch na tematach urządzeń (NIE retained). Cisza mimo osiągalnego koordynatora = martwe radio.
MSG=$(timeout $((PROBE_SECS + 6)) mosquitto_sub "${AUTH[@]}" -t 'zigbee2mqtt/+' -C 1 -W "$PROBE_SECS" 2>/dev/null)
if [ -n "$MSG" ]; then
  [ "${WATCHDOG_VERBOSE:-}" = 1 ] && log "radio OK — żywy ruch na zigbee2mqtt/+."
  reset_fails; exit 0
fi

fails=$(( $(get_fails) + 1 )); echo "$fails" > "$FAIL_FILE" 2>/dev/null || true
log "brak żywego ruchu Zigbee przez ${PROBE_SECS}s przy osiągalnym koordynatorze (licznik $fails/$FAILS_TO_RESTART)."
[ "$fails" -lt "$FAILS_TO_RESTART" ] && exit 0

now=$(date +%s); last=$(cat "$LAST_RESTART_FILE" 2>/dev/null || echo 0)
if [ $((now - last)) -lt "$COOLDOWN_SECS" ]; then
  log "radio wciąż martwe, lecz restart był $((now - last))s temu (<${COOLDOWN_SECS}s) — czekam."
  exit 0
fi

log "RESTART $UNIT — radio martwe mimo osiągalnego koordynatora."
if systemctl restart "$UNIT"; then echo "$now" > "$LAST_RESTART_FILE" 2>/dev/null || true; fi
reset_fails

# Powiadomienie best-effort (bez tagu 'alarm' → zwykłe powiadomienie, nie pełny ekran),
# żeby ciche restarty nie ukryły pogarszającego się problemu z koordynatorem.
if [ -r "$NTFY_TOKEN_FILE" ]; then
  TOKEN=$(cat "$NTFY_TOKEN_FILE" 2>/dev/null)
  [ -n "$TOKEN" ] && curl -s -m 8 -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"topic\":\"$NTFY_TOPIC\",\"title\":\"Zigbee2MQTT zrestartowany\",\"message\":\"Radio Zigbee przestalo odpowiadac - watchdog zrestartowal usluge.\",\"priority\":3,\"tags\":[\"recycle\"]}" \
    "$NTFY_URL" >/dev/null 2>&1 || true
fi
exit 0
