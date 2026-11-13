#!/usr/bin/env bash
# Проверка собранного сервера: `--version` совпадает с server.js и сервер
# поднимается без ExperimentalWarning в выводе.
#
#   tools/ci-smoke.sh <ожидаемая версия> <команда запуска сборки...>
#
# Команда — сама сборка или обёртка (arch -x86_64 …, docker run … под QEMU).
# Под QEMU Node стартует в десятки раз медленнее, отсюда долгое ожидание.
set -u
EXPECTED="$1"; shift

VERSION=$("$@" --version 2>&1 | tail -n 1 | tr -d '\r')
echo "--version: $VERSION"
if [ "$VERSION" != "$EXPECTED" ]; then
  echo "::error::Сборка сообщает версию «$VERSION», ожидалась «$EXPECTED»"
  exit 1
fi

"$@" > boot.log 2>&1 &
PID=$!
for i in $(seq 1 240); do
  sleep 1
  grep -q 'запущен на порту' boot.log && break
  kill -0 $PID 2>/dev/null || break
done
kill $PID 2>/dev/null || true
sleep 1
cat boot.log
grep -q 'запущен на порту' boot.log || { echo '::error::Сборка не стартует'; exit 1; }
grep -qi 'ExperimentalWarning' boot.log && { echo '::error::В stderr просочилось ExperimentalWarning'; exit 1; }
echo 'OK: сервер поднялся, предупреждений нет'
