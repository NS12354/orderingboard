#!/bin/bash
# Opens the ordering board full screen in Chrome kiosk mode (no address bar, tabs or window frame).
# Quit with Cmd+Q. Change URL below to point somewhere else.
URL="https://orderingboard.vercel.app/?kiosk"

CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
if [ ! -x "$CHROME" ]; then
  echo "Google Chrome not found in /Applications." >&2
  exit 1
fi

# A separate Chrome profile so kiosk mode works even while your normal Chrome is open.
PROFILE="$HOME/Library/Application Support/OrderingBoardKiosk"
mkdir -p "$PROFILE"

# Keep the display awake while the kiosk is running.
caffeinate -dimsu -w $$ &

"$CHROME" \
  --user-data-dir="$PROFILE" \
  --kiosk "$URL" \
  --no-first-run \
  --no-default-browser-check \
  --noerrdialogs \
  --disable-infobars \
  --disable-session-crashed-bubble \
  --disable-translate \
  --disable-features=Translate,TranslateUI \
  --overscroll-history-navigation=0 \
  --disable-pinch \
  --autoplay-policy=no-user-gesture-required \
  >/dev/null 2>&1
