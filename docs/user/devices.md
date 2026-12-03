# Simulators and emulators

Solla Code shows iOS simulators and Android emulators running on the computer running Solla Code,
live, in their own dedicated **Simulator** right-panel surface. Click, drag, scroll, and type to
use them, from that computer or from a connected phone.

## What you need

- **iPhone and iPad:** a Mac with Xcode. Solla Code uses Xcode's simulators and opens their live
  view with [serve-sim](https://github.com/EvanBacon/serve-sim) (downloaded on first use through
  `npx`, so Node.js must be installed).
- **Android:** Android Studio with the Android Emulator and at least one system image, installed
  from Android Studio's SDK Manager. Adding emulators also needs the SDK Command-line Tools.

When a tool is missing, **Settings → Simulators** says what to install instead of the device list.

## Open a simulator

1. Open the right panel in any chat and choose **Simulator** from the **Open a surface** launcher,
   the `+` tab menu, the split-pane menu, or **Open Simulator** in the Command Palette (`⌘K`).
2. Select a simulator or emulator from the list. Running devices are listed first.
3. The device starts if it is off. A brand-new simulator's first start can take about a minute.

The **Simulator** tab stays separate from **Browser** tabs (with its own device toolbar instead of
a web URL bar or DevTools) and shows the live device screen:

- Use **Switch** to choose another simulator, **Reload** to refresh the stream, **Shut down** to
  power off the device, or **Manage** to jump to **Settings → Simulators**.
- **iPhone and iPad** use serve-sim's viewer, with Home, screenshot, rotate, and the hardware
  buttons along the frame.
- **Android** shows the screen with Back, Home, and Recent apps, plus rotate, volume, and power.
  Click to tap, drag to swipe, use the scroll wheel to scroll, and type or paste to enter text
  into the focused field. Android's stylus handwriting is turned off on emulators Solla Code
  shows, so mouse clicks behave like a finger.

The device list appears for the computer the app is connected to first (its primary
environment). Live views are streamed from that computer to any connected browser or phone client.

## Manage devices

**Settings → Simulators** lists every simulator and emulator, with a **Start** or **Shut down** button
and **Remove**.

Select **Add simulator** to create one:

- Choose **iPhone & iPad** or **Android** when both are available.
- **Model** lists every phone and tablet the installed tools offer, newest first, such as
  iPhone 17 Pro or Pixel 10 Pro.
- **iOS version** or **Android version** lists the versions installed on the computer that can run
  that model. Install more from Xcode → Settings → Components, or Android Studio's SDK Manager.
- **Name** follows the model until you change it.

**Remove** deletes the simulator or emulator and every app and file on it, after you confirm.

Simulators and emulators keep running when Solla Code restarts. Shut them down from the Simulator
toolbar, **Settings → Simulators**, or from Xcode / Android Studio.

## Mobile app

The mobile app does not list local devices. Open a simulator from the desktop or web app, then
watch and control it live from the phone.
