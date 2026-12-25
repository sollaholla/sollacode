# Who controls a browser tab

Every tab in the browser panel has one controller at a time: an agent or you. You can always see
which, and you take a tab back with one click.

## When an agent is driving

As soon as an agent acts on a page (opening, navigating, clicking, typing, scrolling and so on),
the tab is under agent control. The page stays visible, but a clear cover lies over it, so your
clicks, scrolls, touches and keys do not land in the middle of the agent's work. At the bottom of
the page, a pill shows the controlling chat's avatar, name, and how long it has had control.
Select it to open that chat while its agent keeps using the browser. The take-over hint sits next
to it, above the controls bar when you view the browser remotely.

When the page is unavailable or waiting for a remote picture, a blue control bar shows who has
the tab. Use **Take over** in that bar. Error details and reload controls stay clear of it.

Download prompts, sign-in prompts and human-verification cards stay above the cover and remain
usable.

Agent control expires after 30 minutes without agent activity on that tab, even if the chat is
still working elsewhere. The cover goes away. The tab follows its normal idle-close and approval
rules, and a new agent page action can take control again.

## Taking over

Click anywhere on the covered page, or tap it on a phone. Solla asks **Take over this tab?** first,
so a stray tap doesn't stop the agent mid-step: choose **Take over**, or **Cancel** (clicking the
page again or pressing Escape also cancels). Once you confirm, the cover goes away at once and the
same chip at the bottom of the page shows **You're in control** with a **Give back** button. Using the browser's own Back,
Forward, Reload or address bar on an agent's tab takes it over without asking, since those are
deliberate.

While you hold the tab, agents cannot act on it. They can still look at it, and any agent action
that was already waiting to run on that tab is cancelled rather than landing after you took over.
An agent that tries to act on your tab waits up to 40 seconds for you to hand it back before it
hears no, and it is told to keep waiting and then carry on in that same tab. It is told not to open
a new tab to redo that work, and not to give up or end its turn while you have the tab. It can
still open new tabs for other work, or ones it was going to open anyway; if one of those is the
same site, it gets a new tab rather than yours.

## Getting control back to the agent

- **Give back** on the browser chip — or **Hand back tab** (**Hand back N tabs** when you hold more than one) in the bar above the chat composer on web, desktop, and mobile — returns control to the agent immediately.
- Otherwise it returns by itself 30 seconds after your last click, key, scroll, pointer move or
  touch on the page, as long as an agent is still working in that tab.
- If no agent has used the tab for 30 minutes, it is not handed back: it stays yours, with no
  cover, until the browser's usual 30-minute idle timeout closes it. If an agent comes back to
  it before then, it takes control again.
- While an agent is waiting on you in that page (a sign-in, a download answer, a verification
  check), it stays yours until you give it back, or until its chat stops (see below).

## When the chat stops

Once the agent's chat stops working (it finished, or you stopped it) and stays stopped for a few
seconds, it lets go of its tabs. The cover goes, and if you were holding a tab there is no **Give
back** any more: a finished agent is never handed a tab. The tab stays open and is yours. If the
chat starts working again and its agent acts on the tab, it takes control again as usual.

A chat counts as working while a turn runs, while its next turn is queued (Agent mode between
turns) and while its background tasks run. A chat and its side chats share their tabs, so what
counts is the chat that took the tab: a tab the main chat drove is let go when the main chat stops,
even while a side chat works on something else, and a tab a side chat drove is let go when that
side chat stops.

Tabs you opened yourself, that no agent has acted on, never get a cover.

## After a restart

Open tabs come back when Solla Code restarts. Restarting also stops the local servers that chats
started, so a tab on one of them would only show "connection refused". As Solla Code starts, before
any page loads, it checks each tab on this computer (localhost, 127.0.0.1 and the like): if nothing
answers on that port, the tab is closed. Tabs on other sites are always kept, and so is a local tab
whose server is still running or doesn't answer clearly.

If the desktop window crashes, it [reloads by itself](./window-recovery.md) and agents can use the
browser again.

## Several chats in one browser

A chat and its side chats share one browser. Each still marks the tabs it is working in, and
your control applies to every agent in that group: once you take a tab over, none of them can
act on it until it returns.

## Browser DevEx toolbar, diagnostics & style tweaker

The desktop browser toolbar puts everyday web development controls one click away:

- **Pick / Annotate (`mod+shift+c`):** Select elements, draw regions or freehand sketches, and tweak live CSS before attaching visual context to the chat. The expanded style tweaker reads loaded page fonts, discovers `:root` CSS color and length variables (safe across cross-origin stylesheets), accepts flexible CSS units (`px`, `rem`, `%`, `auto`, `var(--...)`), displays the selected element's CSS classes, and provides layout controls (`display`, `flex-direction`, `justify-content`, `align-items`, `flex-wrap`).
- **Click-to-source:** When a picked element resolves to a source file in your workspace, clicking its file/line chip in the composer or sent message opens that exact file and line in the built-in editor.
- **Viewport presets & zoom (`mod+shift+e`):** Switch between responsive fit, mobile, tablet, and desktop viewport presets (`1280×720`, `1440×900`, `1920×1080`) or adjust zoom directly from the toolbar.
- **Live Console & Network drawer (`mod+alt+j`) & DevTools (`mod+alt+i`):** Toggle the collapsible drawer to inspect live console logs (with an error/warning badge) and network requests with status filters, search, clear, and one-click **Send errors** / **Send to agent** actions to attach errors or failed requests directly to the composer.

## Related

- [Controlling the desktop browser from your phone](./remote-browser-control.md)
- [When the desktop window crashes](./window-recovery.md)
- [How explicit tab control works](../architecture/preview-tab-control.md)

### Mention browser tools in chat

Type `@t3-preview` in the composer to reference Solla's browser tools. Add a slash to browse the
individual tools, or type a specific reference such as `@t3-preview/preview_status`. Short names such
as `@t3-preview/status` also work. Solla resolves the mention for the model using the tools available
to the current chat. Other Solla categories, such as `@t3-artifacts`, appear in the same `@` menu.
In the web and desktop apps, hover over a tool mention or focus it with the keyboard to see the
exact tool name and description.
