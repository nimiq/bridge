# Preview: the page in every state, and a check of its layout

Shows the built page in each state of the design without a chain, a wallet or a relayer, takes
pictures, and fails if something is cut off, too wide, too small or over the border. Nothing here
ships: it is not under `src/`, so it is not in the package.

```
python tests/preview/serve.py [--port 8099]        # then open http://127.0.0.1:8099/?state=W5-again
node tests/preview/check.ts                        # builds, then all states in all sizes
node tests/preview/check.ts --only B-lock-ready,W5-again --sizes 360x740,1280x800
node tests/preview/check.ts --self-test            # proves each rule on a page of its own
```

`check.ts` takes `--no-build` to use the page as it was built, `--run` to let the clock run on in the pages (`&clock=run`, to see that a tick keeps the caret and the menus; what a time says does not count then), and `--jobs` (default 6) for how many
pages are open at once. Chrome is `$CHROME`, else `google-chrome`; the server runs with `$PYTHON`,
else `../venv/bin/python`, else `python3`. Pictures go to `tests/preview/out/<state>-<width>.png`,
whole pages, as tall as they are. Exit code 1 if any rule is broken, a step finds nothing, or
`--only` names no state; 2 if the check itself could not run.

CI runs the self-test, and some of the states in two sizes: see the `web` job in
`.github/workflows/test.yml`.

## What a state is

`states.ts` has one for each desktop screen of the canvas, by its name, and some more (`unsure`,
`redeeming`, `failed`, `reading`, `offline`, `no-history`, `long-amount`, `long-names`, and others
the design needs). A state says what the page's surroundings are: what the browser stored, what the
server answers, which wallets there are, what the Nimiq Hub's window does. The page's own code runs
on top of that, so a state shows what it shows in real life.

`serve.py` serves the built page through `create_app`, with the real headers and files, on 127.0.0.1.
`/?state=NAME` adds one script tag, `seed.js`, before the page's own, and the page goes on from there
to the bridge of the state, as it does from the root of a real server: `/polygon/?state=NAME`. The
check opens that address itself. It fills `localStorage`,
answers `fetch("/api/...")` from the state (also for what the page's polling asks, consistently with
the records), announces the stand-in wallets (EIP-6963), and gives `window.open` the Hub's outcome:
it answers, waits, closes or is blocked. A request that nothing answers is a console error.

Times in a state's records are seconds from the load, so `-438` is 7:18 ago and "Open for 7:18" is
right whenever the state is opened. A transfer that ended is stored open, at its last step, with
the answer the server gives first (`answer` in the record): the page ends it, as in real life.

**The clock.** In `?state=` pages `Date` stands still at the moment of the canvas, 16 December 2026,
12:11:18, while timers run, so that pictures are the same each time. `&clock=run` lets it run on
(records then count from the real now). `check.ts` also sets the browser's locale to en-US, its zone
to UTC and its language to en-US: times of day come in the 12-hour clock ("12:04 PM"), not as on
the canvas.

A state may name the widths, `from` and `to`, in which it is run: the account menus A1 and A2 are for
740 px and more, `M2-menu` is the menu of the links from 740 to 1119 px, and `TP-menu` is what stands
there below that. Steps in `narrow` come before those in
`do` below 740 px, where the searches of History are behind "Find one by its hash".

The states `S1` to `S8` are of a server with two bridges, which the canvas does not draw: the other
bridge in the header, in the menu of the links and in that of a phone, a transfer that this browser
has open on the other bridge (`elsewhere` in the state), and the menu while a wallet asks.

`do` steps act after the page has settled. They name elements by what a user sees, not by class:
`["click", "Lock NIM"]` takes the button, link, summary, tab or tick box with that text or label (the
whole of it first, else its beginning); `["type", "12,500 into Lock NIM"]` types into the field of the
form of that button, else into the first field of the side that is named after "into" (`nimiq` or
`evm`, by `data-shore`), else into the field with that label. A step that finds nothing, or only a
disabled target, is a fault (`step`) in every run. The burn states start with
`["click", "Switch direction"]`, the accessible name of the sign (`border.label`).

## The contract with the page

The check looks at what is visible. It knows the two sides of the page, and the sign on the border
between them, by three names, which the page has to carry:

| Attribute | On |
|---|---|
| `data-shore="nimiq"` | the left side, or the upper one on phones: the whole box of the Nimiq side. In History each cell and each search is one, as its rows lie across both |
| `data-shore="evm"` | the other side |
| `data-sign` | the sign on the border (arrow, tick, switch, red `?` or `!`) |

Without them only the checks that need none run, and the output says which were skipped (`skipped
outside-side: the page has no [data-shore]`).

## The rules

Every line names the state, the size, the rule and the element's text. Pictures are taken once the
fonts are loaded and nothing moves (`prefers-reduced-motion` is on), and only after the state has
settled.

| Rule | Broken when |
|---|---|
| `page-wider` | the page scrolls sideways, or an open dialog does |
| `tiny` | a text has less than 10 px, or dots that leave nothing of it |
| `outside-window` | visible text, or a target, lies left of the window, above the top of the page, right of the window where the page does not scroll to it, or, if it is fixed, below the window (fixed elements, absolute ones, menus), unless a scroll container holds it, which may be the fixed box itself |
| `outside-side` | a text, or a button, of a `[data-shore]` reaches beyond it. By the rectangles of the text itself (`Range.getClientRects`, cut down to the line's box where a tight line height makes that smaller), as far as nothing clips them. Needs `data-shore` |
| `under-sign` | the same, into the `[data-sign]`. Needs both |
| `cut` | an element whose overflow is hidden or clipped has content past any of its four edges. Dots count only where the browser draws them: `text-overflow: ellipsis` on a block, for text in one line directly in it or in inline boxes (not in a flex box, nor in a block child); a line clamp counts too. A number in a field counts by the `scrollWidth` of the input, and a field that is lower than its line is cut. A box that clips only a decoration is not told; one that clips text, a picture, a button or a field is |
| `small-target` | a link, button, field, `summary`, `[role=button\|menuitem\|tab]` or tick box (with its label) is under 44 px in either direction. A link is left out only in running text: three words or more in its flow, which only a `<br>` or a block ends (so a link that wrapped onto a line of its own is in it); not two links parted by a dot, not one beside a label, not one after a `<br>` |
| `console-error` | the console shows an error, a request fails, or an exception is thrown |
| `csp` | the Content-Security-Policy blocked something: the console says so, and the page's own `securitypolicyviolation` listener is read as well |
| `dialog` | the page opened an `alert`, `confirm` or `prompt` |
| `model` | the transfers the browser keeps after the steps are not those that `model.ts` says (kind, status, with a hash or without), so the model of the tests and the page agree |
| `said` | the page, from 740 px, does not show a text that its components say by themselves, not a view (`page` in `expected.ts`, and `desktop` from 1120 px or `tablet` below that where these differ), or a phone does not show those of its screen in their order (`phone`) |
| `step` | a step of the state found nothing, or only something disabled |
| `clock`, `funds`, `click`, `held`, `double`, `popup`, `focus`, `find`, `list`, `copy`, `refresh`, `slide`, `drop`, `drag`, `tablet`, `turn`, `menu`, `red`, `keyboard`, `order`, `bridges`, `start` | see below |

Windows that the page opens are not watched in a browser of their own: `seed.js` stands in for the
Hub's window, and any other `window.open` is a console error.

### In use

What a picture does not show is in `use.ts`, with real keys, clicks and touches, and runs at 1280 px
each time (what is for phones at 390 px, and a few at widths of their own), whatever `--only` and `--sizes` say.

| Rule | Broken when |
|---|---|
| `clock` | something that the user is doing does not outlast the page being drawn anew each second: the caret in the amount, an open account menu, a button that asks for a second click |
| `funds` | gas that arrives does not bring back the button to mint, or a deposit does not take away the red line of the amount, or does touch the amount, the focus or what is selected there |
| `click` | a click is lost because the page moved between its press and its release, or Enter because the field has only just appeared; in another direction Enter waits |
| `held` | a key that is held down does more than one press: it confirms what it has just armed, or presses the button that has taken the place. Or a pointer that went down on the button before does so when it comes up. Or a click by software is lost long after that |
| `double` | the second half of a double click presses the button that has taken the place, or a quick click elsewhere is lost |
| `popup` | the Hub's window is not opened before the page's own listener for the click returns, not even a microtask later. Or the Hub hears of a lock that is not what was asked for |
| `focus` | the keyboard loses its place when the button that was pressed is gone, or the page moves a focus that the user has put elsewhere, or a click on the ground gives a side the focus |
| `find` | in History: what was wrong with a hash does not stand at its field, or stays when the text changes, or the text goes, or the button does not say that it looks, or is not off meanwhile (the other one, and "Lock NIM", stay on). Or Enter that is held asks twice. Or a transfer that is found is shown to somebody who has left, or asked for something else meanwhile: it is only listed then |
| `list` | "Show", "New transfer", "Show older" or "Clear finished" do something else, or leave the keyboard without its place; what "Clear finished" asks is not taken back by Escape, by whoever goes elsewhere, or when it would remove other ones; what is said of a transfer ends less than 16 px before "Show" (at 740, 768 and 780 px; that of a failed one also at 1120 and 1280 px), or a status wraps at these widths; the right half leaves the line of its heading (up to 3440 px); a column or the sign of direction has no words; on a phone (320 and 390 px) the largest amount has less than 12 px, or its lines end elsewhere than after a comma |
| `copy` | an address is not copied as the wallets show it, or not selected as one text, or the button does not say how it went |
| `facts` | on Configuration the address of an oracle begins less than 12 px after the oracle's name (740 to 1920 px, with the longest name of a chain) |
| `refresh` | "Refresh" on Status does not show that it works, moves something, or asks twice |
| `slide` | something slides while the window gets another width (1400 to 600 px), or the border does not slide when the direction is switched, or does so for somebody who wants less motion |
| `drop` | there is not exactly one way to the other parts of the page: the links from 1120 px, "Menu" with a dark list from 740 px, the menu of a phone below that. Or the list does not behave as the menus of the accounts do, by mouse, touch or keyboard, stays open at a width that has none, or leaves the keyboard without its place then |
| `drag` | while a window is dragged from 1400 to 340 px, the amount, a hash, the tick box, the caret or the focus is lost, the page scrolls sideways, or something jumps elsewhere than where the layout changes (1120, 900 and 740 px). The same while it gets lower, from 900 to 340 px, where the layout changes at 500 px |
| `tablet` | a tablet, by its user agent, at 768 and 1280 px, has the words or the order of a phone, or is not sent to the app of a wallet |
| `turn` | a phone that is held sideways has the fewer words of one column, or does not get them back. Or by turning it a button to connect loses the focus, or what was told of a link is gone. Or a menu stays open, or the words stay, if no `resize` event tells of it |
| `menu` | the menu of a phone does not take the focus and give it back, lets it go behind the menu, or lets the page there scroll. It stays in a window that is so wide that it has the links, or the other menu, or the first of these does not get the focus then. It does not close by its cross, Escape, a part that is chosen, or the way back. It does not scroll on a low screen. "Change" does not open the Hub's window within the click, or "Disconnect" leaves the keyboard without its place |
| `red` | on a phone a name, or a summary, is less than 14 px above the white strip of a red line |
| `keyboard` | the amount, or what is wrong with it, is not to be seen once the keyboard of a phone has taken the lower half, also if it is held sideways |
| `order` | at 390 px something is read before what stands above it, in any state |
| `bridges` | the menu of the bridges, which is dark, ends less than 12 px before the border between the sides (1120 to 1440 px, with the Nimiq side at its narrowest, the longest name and the sign); an entry does not lead to its bridge with the part of the page that is shown, or the page's own bridge leads somewhere; another bridge can be chosen while a wallet asks; the root does not go on to a bridge, or does not keep it for the next visit |
| `start` | the page does not say why it cannot start, or "Refresh" does not bring it once the server answers. Or an EVM wallet that hangs keeps the page from showing the Nimiq side or from following transfers, or one that is only slow is offered to be connected first |

`seed.js` helps with `&clock=run`, `&config=late` (no answer at first), `&config=broken` (half of one),
`&storage=forbidden`, `&storage=full` (nothing can be written), `&prepares=more` (the server prepares ten times the amount), `&clipboard=refused` and
`&accounts=300` or `&accounts=never` (a wallet takes so many ms to say which account is connected, or does not), `&slow=/api/status` (the answers to that take a second, or `&wait=3000` ms), `&finds=ab` (there is a transfer whose hash begins so, which the page does not know), `&resize=lost` (no `resize` event reaches the page). It stands in for the clipboard, too.

Phones, by their size (under 500 px on the short side), get a phone's user agent, as the page tells
them apart that way.

## The self-test

`node tests/preview/check.ts --self-test` runs the rules on a small page of its own, in the same
Chrome: one fault for each rule, and the same page without it. A rule that misses its fault, or
finds something on the page without it, fails.

## What the state says: the comparison with the canvas

`tests/preview/expected.ts` lists for each state the name of its view and the main texts and
numbers, from the canvas (and from the spec where the canvas has no screen). `tests/js/preview-states.test.ts`,
part of `pnpm test`, runs every state through `transferView`, `historyView` and `statusView`
(`model.ts`: the records after the server's first answer, with what the steps enter) and fails
when a text goes missing or the view's name changes. The canvas files are not needed. Where the page
differs from the canvas on purpose, `expected.ts` says so.

## What the check cannot see

It looks at boxes. So it does not find: text under or over other text (a text hidden by an element
in front, or lines that overlap), text in `::before` or `::after`, a label wider than its button
that still lies within the side, a placeholder that is cut, `clip-path`, `contain: paint` or
`mask` that hide text, a menu that is covered by another, wrong colours or contrast, and anything
that depends on hover or focus. Look at the pictures.
