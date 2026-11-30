# Lobby Dining Demo

## Open on your Mac
1. Extract the ZIP and move the Lobby-Dining-Demo folder to your Desktop.
2. Double-click index.html to launch the interactive kiosk in your browser.
3. To run a local HTTP server instead, open Terminal and run:
   cd ~/Desktop/Lobby-Dining-Demo
   python3 -m http.server 8000 --bind 127.0.0.1
4. Visit http://localhost:8000/ in your browser. Press Control-C in Terminal to stop the server.

No npm install or build is required. The site uses plain HTML, CSS and JavaScript.

## Source
- index.html — kiosk enclosure, page markup and CSS
- app.js — ordering flow, cart, modifiers, QR handoff, mobile checkout and demo tracking
- menu-data.js — restaurant menu data and published listing links
- qr.js — QR encoder (MIT license notice retained in the source)
- assets/ — lobby background and illustrative food photography

To edit the interface, open the folder in Cursor or another code editor.

## Demo boundaries
Menu pricing is a snapshot of published listings. Food photography and modifiers are illustrative.
Payments, restaurant fulfillment and delivery status are simulated. No credentials, payment processing or live courier integration are included.
The QR code currently targets the hosted demonstration URL configured in app.js (BASE). Local previews work independently; phone QR checkout uses the hosted demo unless BASE is changed to a reachable deployment. The kiosk does not automatically sync cross-device payment status.

## Running on the kiosk display
- **On the vertical monitor in Chrome:** open https://orderingboard.vercel.app. On a portrait screen it switches to the full-screen kiosk layout automatically and shows "Tap anywhere to start". One tap hides the browser completely. Press Esc to exit full screen, or F to toggle it.
- **Survives reloads:** use Chrome's own full screen (View → Enter Full Screen, or Ctrl+Cmd+F) and untick View → Always Show Toolbar in Full Screen. Or double-click `Launch-Kiosk.command`, which opens Chrome as a full-screen app window.
- On a landscape screen the lobby demo view (kiosk photo) shows instead; click **⛶ Focus screen** to go full screen. Add `?kiosk` to force the kiosk layout or `?demo` to force the demo view.
- Kiosk mode keeps the screen awake, hides the mouse cursor after 3 seconds, and blocks right-click and pinch-zoom.
- Set the display to portrait in System Settings → Displays → Rotation if it shows sideways.
