# Self-hosted ntfy (push/alarmy na telefon)

Powiadomienia push do aplikacji mobilnej SimpleHome idą przez **self-hosted ntfy**
na tej samej maszynie co panel. Panel publikuje alarmy na temat `alarm`, aplikacja
(foreground service) subskrybuje ten temat i na alarm pokazuje pełnoekranowy ekran.

## Instalacja (Debian 13 / amd64)

```bash
# najnowszy .deb z oficjalnego wydania
URL=$(curl -fsSL https://api.github.com/repos/binwiederhier/ntfy/releases/latest \
  | grep -oE '"browser_download_url": *"[^"]*linux_amd64\.deb"' | head -1 \
  | sed -E 's/.*"(https[^"]+)"/\1/')
curl -fsSL -o /tmp/ntfy.deb "$URL"
sudo dpkg -i /tmp/ntfy.deb
```

## Konfiguracja serwera — `/etc/ntfy/server.yml`

```yaml
base-url: "http://10.0.0.21:8090"
listen-http: ":8090"
auth-file: "/var/lib/ntfy/user.db"
auth-default-access: "deny-all"      # nikt bez tokenu nie czyta ani nie pisze
cache-file: "/var/lib/ntfy/cache.db"
cache-duration: "12h"                # apka nadrabia alarmy po reconnect (since=)
attachment-cache-dir: "/var/lib/ntfy/attachments"
```

```bash
sudo systemctl enable --now ntfy
curl -s http://127.0.0.1:8090/v1/health     # {"healthy":true,...}
```

## Użytkownik, dostęp i token

```bash
PW=$(openssl rand -hex 16)
printf '%s\n%s\n' "$PW" "$PW" | sudo ntfy user add shome   # rola user; hasła nie trzymamy
sudo ntfy access shome alarm rw                            # dostęp tylko do tematu 'alarm'
sudo ntfy token add shome                                  # -> token tk_... (SEKRET)
sudo chown -R ntfy:ntfy /var/lib/ntfy && sudo systemctl restart ntfy
```

Token (sekret) trzymany jest w `/etc/simplehome/ntfy-token` (root, `600`).
**Nigdy nie commitować tokenu ani hasła.**

## Wpięcie w panel

W ustawieniach powiadomień panelu (`settings['notifications']` w bazie lub przez
GUI → Powiadomienia):

| pole | wartość |
|------|---------|
| `ntfy_enabled` | `true` |
| `ntfy_url` | `http://127.0.0.1:8090` (panel publikuje lokalnie) |
| `ntfy_topic` | `alarm` |
| `ntfy_token` | *(z `/etc/simplehome/ntfy-token`)* |
| `ntfy_panel_url` | `https://10.0.0.21:3000` (przycisk „Otwórz panel") |

Zapis do bazy jest bezpieczny bez restartu usługi (SQLite w trybie WAL, a panel
czyta konfigurację świeżo przy każdym wysłaniu).

## Weryfikacja

```bash
TOKEN=$(sudo cat /etc/simplehome/ntfy-token)
# publikacja (dokładny format panelu: JSON na adres bazowy)
curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"topic":"alarm","title":"Test","message":"Alarm testowy","priority":5,"tags":["rotating_light"]}' \
  http://127.0.0.1:8090 -o /dev/null -w "pub: %{http_code}\n"       # 200
# odczyt z cache
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8090/alarm/json?poll=1"
# bez tokenu -> 403
curl -s "http://127.0.0.1:8090/alarm/json?poll=1" -o /dev/null -w "sub bez tokenu: %{http_code}\n"
```

## Dostęp z telefonu

Aplikacja łączy się z ntfy pod tym samym hostem co panel, na porcie `8090`
(np. `http://10.0.0.21:8090` w domu, `http://10.10.8.74:8090` przez ZeroTier).
Endpoint panelu `GET /api/app/push-config` zwraca aplikacji `{url, topic, token}`
(url wyliczony z hosta żądania), więc apka sama wie, gdzie subskrybować.
