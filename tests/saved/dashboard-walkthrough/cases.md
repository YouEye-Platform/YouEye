# Dashboard walkthrough

- A drawer that takes longer than the welcome to preload still gets a full wait when the person starts. The welcome stays centred until a target is ready.
- The focused button identifies the title, explanation and progress even on successive steps called Next.
- The nine dots show pins and suggestions. The tip describes search without promising that all apps appear as pins. Translated tab names match the phone bar.
- The phone sheet moves while the light opens. The pointer aims at the final position of its controls.
- When the app list takes longer than the first measurement, the welcome omits the count. Drive arriving before or after Show me has its stop and its dot on both surfaces, also when the first read of the apps failed.
- YouEye AI is a part of the System and has no tile. Only Drive leads the suggestions and has its own stop. An administrator reads that AI is set up in Settings; a member does not. An AI chat app from the Market is treated like any other app.
- The rows of the drawer touch each other. The light on Drive stays clear of the heading above it and the next app's icon.
- When the apps answer 1.85 to 2 seconds after Show me, just as the wait ends, the light still follows the drawer to its full size. It equals the drawer plus 8px on each side.
- The welcome opens once by itself, before the button "Show me around" is there. After Not now, Skip, Esc or a reload in the middle the button stays; Done or putting it away takes it off for good, in the person's other tab too. The next visit shows neither.
- People who had the welcome before the button came get no button; who never had it gets both.
- Two tabs open a new person's home together: one welcome, and the button in the other tab.
- 360x640, 390x844, 412x915, 430x932, 700x600 and 1280x800, full pages of apps, with and without the install row: the button's 44px cover no tile, widget, dot, bar or row. While the home is edited it is away.
- The note after Not now on a phone stands above the button, not on it.
- A long press offers "Hide this" and does not start the tour. Without a mouse there is no unseen × under a finger.
- The account menus hold no tour. Settings, Profile opens it at `/?walkthrough=1`, also for people without the button, and leaves no button behind.

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | 430x932, the Drive stop open for 3 s, an install ends and its app sorts before Drive: the light stayed on the empty place | ui walkthrough-follow.browser "the light stays on Drive's tile" |
| Range review round 1 | The same stop, and the install row goes, comes, or grows with a failed install: the tile moved, the light did not | ui walkthrough-follow.browser "the light stays on Drive's tile" |
| Range review round 1 | 412x915 with five more apps and the install row: Drive's tile starts below the pages' edge and the light fell on the floating bar | ui walkthrough-follow.browser "a Drive tile below the pages' edge" |
| Range review round 1 | An installed window 1024 or 1440 wide has no phone home: the welcome never gave its count and Show me waited 2 s | ui walkthrough-follow.browser "an installed window wider than a phone" |
