#!/usr/bin/env bash
# ==============================================================================
# SimpleHomeTelemetry — aktualizacja zlecona z panelu (Ustawienia serwera → Aktualizacja).
#
# Uruchamia ją usługa simplehome-update.service (root), gdy panel utworzy plik
# <DATA_DIR>/update.request. Skrypt robi to samo co ręczna aktualizacja:
#   git pull --ff-only (jako właściciel repozytorium) && ./install.sh
# Postęp: <DATA_DIR>/update.log, wynik: <DATA_DIR>/update.status (panel tylko je czyta).
#
# Użycie: update.sh <katalog repozytorium> <katalog danych>
# ==============================================================================
# Całość w funkcji: bash wczytuje ją w całości przed startem, więc podmiana tego pliku
# przez install.sh w trakcie aktualizacji nie psuje działającego skryptu.
main() {
  set -uo pipefail
  local src_dir="$1" data_dir="$2"
  local log="$data_dir/update.log" status="$data_dir/update.status"
  local started owner code
  started="$(date -Iseconds)"
  rm -f "$data_dir/update.request"

  write_status() {
    printf '{"state":"%s","started_at":"%s","finished_at":"%s","exit_code":%s}\n' \
      "$1" "$started" "${2:-}" "${3:-null}" > "$status"
    chmod 644 "$status"
  }

  write_status running
  : > "$log"
  chmod 644 "$log"
  exec >> "$log" 2>&1

  echo "== $(date -Iseconds) Aktualizacja panelu z ${src_dir}"
  if [ ! -d "$src_dir/.git" ]; then
    echo "[BŁĄD] ${src_dir} nie jest repozytorium git (przeniesione lub usunięte?)."
    write_status failed "$(date -Iseconds)" 1
    return 1
  fi

  owner="$(stat -c %U "$src_dir")"
  as_owner() { if [ "$owner" = "root" ]; then "$@"; else runuser -u "$owner" -- "$@"; fi; }

  echo "== Pobieranie zmian (git pull --ff-only jako ${owner})"
  as_owner git -C "$src_dir" pull --ff-only
  code=$?
  if [ "$code" -eq 0 ]; then
    echo "== Wersja: $(as_owner git -C "$src_dir" log -1 --format='%h %s')"
    echo "== Budowanie i instalacja (install.sh)"
    (cd "$src_dir" && ./install.sh)
    code=$?
  else
    echo "[BŁĄD] git pull się nie powiódł — lokalne zmiany w repozytorium? Sprawdź: git -C ${src_dir} status"
  fi

  if [ "$code" -eq 0 ]; then
    echo "== $(date -Iseconds) Gotowe."
    write_status success "$(date -Iseconds)" 0
  else
    echo "== $(date -Iseconds) Aktualizacja nieudana (kod ${code})."
    write_status failed "$(date -Iseconds)" "$code"
  fi
  return "$code"
}

main "$@"
exit $?
