#!/bin/zsh
# Periodic ticket availability checker with optional Telegram notifications.
#
# Notifications interface:
#   This script calls `tg_notify "<message>"` when tickets are found.
#   Define this function/command before sourcing or running the script.
#
#   Minimal example (add to your ~/.zshrc or a separate file you source):
#
#     tg_notify() {
#       curl -s -X POST "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/sendMessage" \
#         -d chat_id=<YOUR_CHAT_ID> \
#         -d text="$1" > /dev/null
#     }
#
#   If tg_notify is not defined, the script logs results to stdout only.
#
# Usage:
#   TARGET_DATE="2026-07-15" ./check_date.sh
#   Or set TARGET_DATE below and run ./check_date.sh

# Load optional local notification helper (not required)
[ -f ~/Documents/tg_notify.sh ] && source ~/Documents/tg_notify.sh

# ── Configuration ────────────────────────────────────────────────────────────
TARGET_DATE="${TARGET_DATE:-2026-09-01}"   # Override via env: TARGET_DATE=... ./check_date.sh
SLEEP_TIME="${SLEEP_TIME:-600}"            # Seconds between checks (default: 10 min)

# Routes to monitor: "departure_id:arrival_id:label"
# City IDs: Tbilisi=1, Ambrolauri=2, Batumi=4, Kutaisi=5, Mestia=6, Natakhtari=7, Aktau=8
ROUTES=(
    "6:5:Mestia-Kutaisi"
    "6:7:Mestia-Natakhtari"
)
# ─────────────────────────────────────────────────────────────────────────────

_notify() {
    local msg="$1"
    if command -v tg_notify &>/dev/null; then
        tg_notify "$msg"
    fi
}

echo "Starting ticket availability checker"
echo "Target date: ${TARGET_DATE}"
echo "Routes:"
for route in "${ROUTES[@]}"; do
    IFS=':' read -r dep arr name <<< "$route"
    echo "  - ${name} (${dep} → ${arr})"
done
echo "Check interval: ${SLEEP_TIME} seconds"
echo "Press Ctrl+C to stop"
echo ""

while true; do
    FOUND_COUNT=0

    for route in "${ROUTES[@]}"; do
        IFS=':' read -r dep arr name <<< "$route"

        OUTPUT=$(node src/cli.js -d ${dep} -a ${arr} -s ${TARGET_DATE} -q 2>&1)

        TICKETS_LINE=$(echo "$OUTPUT" | grep "Maximum tickets available:")

        if [ -n "$TICKETS_LINE" ]; then
            TICKETS=$(echo "$TICKETS_LINE" | awk '{print $NF}')
            if [ "$TICKETS" -gt 0 ] 2>/dev/null; then
                echo "$(date) - ✅ ${name}: ${TICKETS} tickets available!"
                _notify "🎫 ${name} on ${TARGET_DATE}: ${TICKETS} tickets available!"
                FOUND_COUNT=$((FOUND_COUNT + 1))
            else
                echo "$(date) - ❌ ${name}: 0 tickets"
            fi
        else
            echo "$(date) - ❌ ${name}: No flights found"
        fi
    done

    if [ $FOUND_COUNT -eq ${#ROUTES[@]} ]; then
        echo "$(date) - ✅ All routes have tickets available! Stopping."
        break
    fi

    echo "$(date) - Waiting ${SLEEP_TIME} seconds before next check..."
    echo ""
    sleep ${SLEEP_TIME}
done
