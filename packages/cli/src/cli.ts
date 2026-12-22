#!/usr/bin/env node
/**
 * clara-screen on the command line. Desktop commands print JSON over the same tool table the MCP
 * server exposes (`call <tool>` reaches any of them directly). Exit status: 0 done, 1 refused or failed (the JSON
 * says why), 2 the command line itself was wrong.
 */
import { BACKEND_IDS, ScreenRefusal, VlaBackend, launchEnvironment, strayKeys } from '../../core/src/index.ts'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESSES, installSkill } from './install-skill.ts'
import { ACTION_AS_KEY, OptionError, RUNTIME_OPTIONS, SERVER_OPTIONS, TOOLS, VERSION, actTargetOf, callTool, closeRuntime, createRuntime, cropOf, exitDialogs, menuPathOf, intentTargetOf, optionAsValue, runtimeOptionsFromArgv, serveStdio, toolFailed, vlaControls } from './mcp.ts'
import { MAX_ORIENT_REPLY_BYTES } from './mcp.ts'

const USAGE = `clara-screen ${VERSION}: see and drive desktop windows

Usage: clara-screen [options] <command> [arguments]

Commands
  setup [--json]                        open macOS setup, or check permissions and the bundled CLI/MCP without opening a window
  install-skill [--harness <names> | --all] [--list | --dry-run] [--force] [--home <dir>]
                                        install SKILL.md for detected harnesses, or agents if none are present
                                        choose comma-separated names from ${HARNESSES.join(', ')}
                                        --list checks all by default. --dry-run previews. --force replaces local edits
  launch-at-login [status|on|off]       check or change the installed menu app’s login setting
  health [--force]                      which backends work, blockers, leases, pointer model endpoints
  policy show|profiles|check            policy for this caller, or for another with --for <caller> [--trust-tier <tier>]
                                        check takes --class, and --window N to decide as a call on that window is
                                        decided now, or else --bundle and --user-active|--user-idle: leftOut in the
                                        reply then names what the decision was made without
  clipboard read [--types] | write --text TEXT | copy --window N [--types]
  windows [--app Numbers] [--title-contains text] [--on-screen-only] [--wait-ms n] [--gone] [--lines] [--no-system-chrome]
          [--orient [--look]]
                                        filter by app name or bundle id, or by part of the title. Skip off-screen windows
                                        for a faster list. --wait-ms 5000 waits for a window that fits to exist, or with
                                        --gone for none to be left. A timeout fails, and says which windows are still there
                                        --no-system-chrome leaves out what sits above app windows: the menu bar, the
                                        Dock, status items and open menus, an app's own among them
                                        --lines prints a line per window in about a third of the bytes: number, app,
                                        "title", @x,y width×height, then what applies of front, minimized, offscreen,
                                        system, display N (only when the list spans several displays), panel for
                                        "App", held by "caller" and own (a browser window this caller opened with
                                        open --url). No bundle id or pid
                                        --orient with --app or --title-contains also reads the best window in the same
                                        call: a window this caller opened itself when one fits (own), else the one in
                                        front when it fits, else the first on screen and not minimized, an app's own
                                        window before a status item. The listing is lines, and orient has window, rule
                                        (own, front or first), own: false when the window is not this caller's (it and
                                        what is open in it are the person's or another caller's), held when this caller
                                        holds its lease or heldBy when another does, others (the rest on screen that
                                        fit, this caller's first, each with window, own, held or heldBy), any blocker
                                        in full, down (the backends that are not available, each with why), policy (the
                                        profile, and may: allow, prompt or deny for each action class in that app with
                                        the person idle; idleOnlyForeground when the foreground is given only then) and
                                        ax, the first read. --look adds look, an annotated picture. A part that could
                                        not be read has error in its place. No window on screen: reason says no_window
                                        or none_on_screen and nothing is read (not_listed: the windows could not be
                                        listed, and nativeError says why). dialog is the JavaScript dialog the page in
                                        that window waits on, and wall has error where that page was not asked for a
                                        wall. The reply is at most ${MAX_ORIENT_REPLY_BYTES} bytes: lines
                                        past half of that are counted in linesOmitted, and the read gets what is left
  window <id> [--x n] [--y n] [--width n] [--height n] [--display main|secondary|id]
                                        move or resize in the background with global points (negative x allowed)
                                        --display centers omitted axes and fits placement inside the usable display area
                                        requested coordinates and dimensions round to whole points
  window <id> --action close|minimize|restore
                                        close, minimize or restore in the background, with no other window option
                                        closed and minimized are what the window became. effect no_effect: it already was
                                        a close with ok: false left the window open, usually asking about unsaved
                                        changes: windows is what its app opened instead. Read that with ax and answer it
                                        a minimized window refuses reads and input until --action restore
  open --app "Numbers" [--activate] [--timeout-ms n] [--expect '{...}']
  open --url https://example.com/page [--app "Safari"] [--no-reuse] [--activate]
  open --url https://example.com/page [--app "Safari"] --new-tab [--window N] [--activate] [--expect '{...}']
                                        start an app behind what is in front and wait for its window; a splash
                                        screen is waited out. activated is what was asked, front what happened
                                        settling: true means its windows were still changing when the wait for them to
                                        hold still ended: list them again before choosing one
                                        unexpectedActivation flags a background launch that came forward. Check focusRestored
                                        while an agent holds the foreground an app that is not running is started only with
                                        --activate (busy, reason foreground_held): nothing watches a start under a hold
                                        --app is a name, a bundle id (com.apple.TextEdit) or the full path of the .app, for quit too
                                        --url opens a web page in a browser window of this caller's own, in Safari unless
                                        --app names another browser (Chrome, Chromium, Edge, Brave). window is that window,
                                        which windows marks own; reused: the page went into the one opened there before
                                        (--no-reuse asks for a new one; three of its own at most, CLARA_SCREEN_OWN_WINDOWS)
                                        without --activate the browser is not asked to come forward. a new window can bring a
                                        Chromium-family browser forward all the same, so it waits for five idle seconds
                                        (user_active), and unexpectedActivation says when it happened. while an agent holds the
                                        foreground a new window waits the same way (busy, reason foreground_held; the Safari
                                        family while that browser is in front): again once the foreground is free, or with
                                        --activate under this caller's own hold.
                                        a browser that is not running is not started under a hold, nor a Chromium-family one
                                        while the person is active. detail.started: a refused call had started the browser
                                        frontRestored: false: the new window is in front of the browser's others. front says
                                        whether that browser is the app in front
                                        occluded: the window is wholly covered, and a Chromium-family browser then has no page
                                        to read. only http and https; this Mac, link-local addresses and the policy file's
                                        protectedHosts are refused. the first open in a browser makes macOS ask a person
                                        whether Clara Screen may control it: without that it is no_grant, reason no_automation
                                        inconclusive, reason open_url_unconfirmed: a window may be open and is not this
                                        caller's. do not open the page again: list the windows
                                        an app that is not installed is refused at once, with the closest installed names
  quit --app "TextEdit" [--timeout-ms n]
                                        ask an app to quit and wait for it to go. quit: false with timedOut means it
                                        is still there, usually asking about unsaved changes: windows is what it shows
  look --window N [--out file.jpg] [--annotate] [--edge 1920] [--crop x,y,w,h] [--quality 0.8]
                                        --edge is the longest side in pixels; the reply's edge says when it was
                                        clamped. --crop is part of the window in window points; the reply's crop
                                        says whether it was applied. The shot id works in later commands too
                                        --crop shot:<id>:x,y,w,h is a rectangle seen in an earlier look, in that
                                        image's pixels: its crop and scale are applied for you. Past that image's
                                        edge it is cut, and the reply's crop says cut
                                        occluded means the image may be stale. Check occludedBy and prefer ax
  read-text --window N [--crop x,y,w,h] [--languages ja-JP,ko-KR]
                                        text drawn in the window that ax cannot see (a canvas grid, a chart, a
                                        terminal), recognized on this Mac. lines come in reading order as
                                        [text, x, y, width, height], boxes in window points. With
                                        --crop shot:<id>:x,y,w,h, a rectangle in an earlier look's pixels, the
                                        boxes are in that look's pixels too, and unit says which
                                        Latin and Cyrillic are read. --languages names what else to expect,
                                        most likely first (ja-JP, zh-Hans, ko-KR, th-TH, ar-SA): with it each
                                        line is read in the script it is detected as, which takes longer
  ax --window N [--query text] [--role r] [--exact-name s] [--within text] [--within-role r] [--menubar] [--ref e12] [--skeleton] [--full] [--offscreen] [--in web]
     [--fresh] [--max-bytes n] [--wait-ms n] [--gone] [--loaded]
                                        --menubar reads the left-side main menu (File, Edit) of an app window.
                                        blockedBy in its answer names the dialog of the app that holds the menu
                                        commands back from the window, while one is open: act in that window first.
                                        For right-side status items, find the Menubar window with windows --app "Window Server"
                                        and use ax --window N --query label. Press the item and read its menu with --ref.
                                        --exact-name with --role finds the one element with exactly that name;
                                        --skeleton lists only the containers; --fresh reads past the helper's cache;
                                        --wait-ms 5000 polls fresh reads for a query, role or exact name.
                                        The wait budget limits new reads and fails on timeout. A page attached over DevTools
                                        takes --query, --role, --exact-name and --max-bytes, in waits too. Its lines have no
                                        ref (refs counts them) and say offscreen outside the viewport; omitted counts what
                                        --max-bytes left out
                                        --gone waits for no match instead: only a fresh, complete read of what is in view
                                        with none counts, or the window closing. neverSeen in the answer: no look found a
                                        match, in the second the wait gives one to show (less with a shorter --wait-ms).
                                        offscreen and omitted beside gone: elements outside the view, and rows scrolled out of
                                        it, that were not read. What went may only have moved there
                                        A timeout says what is still there
                                        --loaded holds the read until the window's page has loaded, --wait-ms at most.
                                        loaded in its answer: it has. Without it the time ran out, or no page showed.
                                        loading in any answer: the page is still loading
                                        --max-bytes is the budget for the text (512 to 65536)
                                        a line says the state the app reports, after disabled and focused: selected,
                                        checked (menu item), expanded or collapsed, level=2 (outline row), running (Dock)
                                        a line cuts a label at 80 characters and a value at 60; clipped counts those.
                                        --query follows a cut text with the part that matched: match="…the words…"
                                        --ref e12 adds element: that label and value whole, line breaks and quotes kept
                                        --full gives those texts the bytes the listing leaves under --max-bytes: the same
                                        elements, the shortest texts whole, and a text still cut says its size: valueBytes=2048
                                        offscreen counts what a read left outside the visible part of the window
                                        (a page below the fold, rows scrolled away); --offscreen reads and searches there too,
                                        each such line marked offscreen, within --max-bytes
                                        --in web keeps a read to the page in a browser window, without its toolbar and tabs
  consent <list|accept|deny> [--window N]
                                        list visible privacy prompts or press one matching button and check for closure
                                        give --window when several are up. the press goes in the background first, and by
                                        the real pointer (act --method hid) only when that did nothing and the prompt is up
  intent <click|drag|set_field|menu|scroll_until|choose> --window N [--strategy auto|ax|cdp|vla|decision|event|foreground] [--hint s] [--timeout-ms n] [--decision-threshold n]
         click --target T [--button right] [--count 2]
         drag --from T --to T
         set_field --target T --text s [--submit]
         menu --path "File>Export>PNG"
         scroll_until --target-text s [--visual s] [--container T] [--direction down|up] [--max-steps n] [--step n]
         each verb reads its own options, and one of another verb is refused, not dropped
         --hint is the instruction for a pointer model, and can stand in for the target of a click or a drag
         menu takes --path as whole item titles from the menu bar down to a command; > or › separates them and
         a trailing … may be left out. A path that cannot be followed is refused with nothing pressed. In front,
         the menu that holds a disabled item is opened once and cancelled before the item is taken for disabled:
         error.detail.validated says it still was
         intent choose --target "Deck" --text "Upper deck" brings a dropdown to that option: a pop-up button,
         a page's select, a combo box or a list. set_field does not set one. Give one line of at most
         200 characters and 800 bytes. The text is matched exactly,
         then ignoring case, then as the one option it is part of, and the option is sent once. detail has
         chosen, valueAfter, verified (the control read the option back) and already (it read as chosen, so
         nothing was sent). A text that fits no option is not_found with error.detail.options; one that fits
         several, or only part of a name where the name is needed in full, is not_found with candidates.
         A list that could not be read in full is not a miss: error.detail.reason is options_unread.
         A text that went into the control's field and listed nothing ends as nothing_listed: the
         foreground route is not taken to type the same text again.
         Text in a page that merely holds the words is never taken for an option.
         What the call opened is closed again, or closed: false says that a list may still be open.
         A list that only opens as a menu takes the keyboard of the whole desktop, so the background route
         leaves it closed and the foreground route opens it. A field of a WebKit page that needs the keyboard
         focus goes to the foreground route too. One approval per route covers what the route
         sends: a focus, the keys, the presses, a click and the Escape
  act <press|action|click|drag|scroll|type|keys|set_value|focus|dialog> --window N [--method auto|ax|event|foreground|hid|cdp] [--sensitive]
         press, click --target P [--button right] [--count 2] [--mods cmd,shift] [--borrow-focus]
         action --target P --name action
         drag --target P --to P [--button right] [--mods shift]
         scroll --target P [--dx n] [--dy n] [--unit line|pixel]
         type --text s [--target P] [--confirm]
         keys --keys cmd+s,return [--target P], or one key as --text s [--mods cmd]
         set_value --target P --text s [--confirm]
         focus [--target P], or --method foreground alone to bring the window forward
         --method hid sends one plain left click or press by the real pointer without raising the app: a foreground
         act, for a window that ignores the other ways, such as a privacy prompt
         each kind reads its own options, and one of another kind is refused, not dropped: --name is the
         action of act action or the answer to act dialog, never an aim. --confirm needs a ref or a name as its target
         native drag needs --method foreground. drag also takes --from P for --target. intent drag routes automatically
         a menu bar command by ref is needs_foreground, reason key_window, while another window of its app is
         the key window: press it in a batch with --hold-foreground. while a dialog of the app has the keyboard
         a command the dialog left enabled is refused with the reason blocked, in front or not, and the dialog
         in blockedBy: act in the dialog first. intent click on that ref ends as blocked too, and so does a
         menu path that stops at an item the dialog has disabled. by ref, a command the dialog has disabled is
         refused as disabled, like any disabled control, and names no dialog: ax --menubar names it, in blockedBy.
         the Apple menu is refused by path and by ref: the item titled Apple, and the first item of the
         menu bar whatever it is titled
         for cells, one untargeted type sends real Tab and Return keys on macOS, e.g. --text $'Drink\\tPrice\\n'
         act action --name choose --text "Upper deck" --target e12 is the one act behind intent choose. With no
         method it stays in the background and answers needs_foreground where a menu has to open or keys
         would not reach the window. retryable is true only where nothing was sent and the same call may work

         --keys takes combinations separated by commas or spaces. A comma straight after a plus is the comma key: "cmd+,"
         use space for the space bar. Page scroll requires a point and accepts --mods shift
         with --method foreground a combination that is one of the Mac's own shortcuts is refused before anything
         moves (reason system_shortcut), and so is cmd+tab: --method event posts keys to the window itself. No key
         and no click, scroll or drag goes into the Apple menu (reason apple_menu): in front Escape closes it
         native scroll with no --target scrolls at the middle of the window
         --borrow-focus on a plain click or press by ref (method auto or ax, the left button, once, no --mods)
         allows the way that takes the keyboard while the app is behind others: focus on a control that a press
         left closed, then its key. Without it that way is left out there (tried says ax_focus_key not_in_front),
         since the focus write can bring the app forward. With it the command is an act in front: it needs
         foreground permission and takes the foreground lease, the app may come forward for the key, the front is
         handed back, and tookFocus and focusRestored say what was taken
         --settle-ms n waits that long before the effect is read (0 to 2000, default 200), for a window that is slow
         to show a change, such as a browser window. Over DevTools (--method cdp, or a headless page) no effect is
         read, so a wait is refused there: wait with --expect and its waitMs, or with ax --wait-ms afterwards
         the reply's effect is changed, no_effect (delivered, nothing moved) or unknown; focusRestored says
         whether the window that was in front is in front again, and focusNote beside a false says why not: an
         app the user went to or clicked in, or a window the app opened or the user chose, is left alone on purpose
         sent on the reply, and error.sent on a refusal, say whether any input went into the app: false means the
         same call can go again as it is, and true or no sent means read the window first. An intent says it too
         false is about input alone: the window may have come forward, the keyboard may have been moved to a
         field on the way to keys, the caret may have been put at the end of a text, a pointer may have moved
         with no button held, and a page may have scrolled an element into view. None of those is input, and
         neither is a read. A write the app answered is input, whether or not the app then shows it
         act dialog --name accept|dismiss [--text s] answers a JavaScript dialog (alert, confirm, prompt, or the
         question before leaving a page) on a page attached over DevTools. An act that went out whole before it
         returns it as dialog, with what it wrote (pressesSent, releasesSent, typedChars, combosSent). One that
         the dialog ended part-way is refused as dialog_open with those counts in detail and reason
         delivery_unknown, and one that had sent nothing with reason not_sent. That page takes nothing else
         until it is answered. Only the connection that saw it open can answer: a single command dismisses a
         dialog it leaves open where it may answer one (dismissedOnExit), and says which it left and why
         (leftOpenOnExit), so to accept one, act and answer in one batch or over the MCP server
         act dialog --dialog alert|confirm|prompt|beforeunload says which kind the answer is for: with another
         kind open nothing is answered (dialog_changed)
         act action --target ref:e12 --name check|uncheck|expand|collapse|select|clear|scroll_to reaches that state
         and reads it back as checked, expanded, selected or visible. already: true means it was so: nothing needed doing
         (scroll_to always asks the app to scroll, so it never says already)
         select is the element's own selected state: a row, a tab, a cell through its row. It does not bring a dropdown to an option
  act and intent accept --expect '{"ax":{"exactName":"Subject","focused":true},"waitMs":1500}'
         AX checks use exactName, role or the named/ref target plus value, valueChanged, selected, focused or exists.
         Window checks take opened, closed, titleContains or titleChanged. All checks must verify.
         verification.outcome is verified, failed or inconclusive. Inspect before repeating a mutation.
         failed is error no_effect and names the checks that did not hold. inconclusive is error inconclusive:
         the check could not be made, verification.reason says why (omitted, truncated, ambiguous, window_closed,
         page_asked or page_hidden for a browser window read without its page, a refused read), and the act may
         have worked. expect reads the act's own window: one that closed verifies closed and an ax check with
         exists false, and nothing else.
         a stop that ended the hold on the window before the check is error stopped, with the stop's reason and
         detail.expect not_checked: the input went (sent true), and a batch ends there.
         intent set_field --submit with no --expect looks for a sign that the submit was taken: detail.submitted
         with detail.sign, or error inconclusive (submit_not_seen) when nothing shows. --expect replaces that look.
         the signs: window_closed (its owner no longer lists it), title_changed (since the confirm went out, from a
         helper that says that title), field_gone (a fresh, whole read has no field of that role and name),
         value_changed (the field is empty), focus_left (after Return, from a helper that says the app named the
         field as it went, with the owner not at work in the window).
         a field that only holds other text, or a ref the helper dropped when the window changed size, is no sign
         already on a press or a write that reported no_effect: the tab was selected, the field had the keyboard
         or held the text. Nothing needed doing.
         A single auto command shortcut reports matchedMenu or needs_foreground for a disabled item.
  vla --window N --instruction "Click the Save button" [--end-rule release|status] [--foreground] [--timeout-ms n] [--warmup]
  vla and intent accept --roi x,y,w,h or JSON '{"x":100,"y":40,"width":300,"height":200}' in window points
         to magnify a region for Dexter (native windows only). --trace adds timing and pointer state per observation.
         Each run's view reports effectiveRoi, jpegSize and magnification. A null focusRestored means no handback was reported.
         --no-progress-ms 2200 and --no-progress-calls 10 set the stall thresholds for release tasks.
         Use intent --strategy vla to require the pointer model.
  vla-check [--vla-url ws://host:8765/ws]   probe the optional pointer model; exit 0 only when it answers
  decide --window N --questions '{"done":{"type":"noul","instructions":"Is the modal closed?"}}' [--shot] [--annotate] [--no-ax] [--crop R] [--context S] [--model M] [--local-only] [--timeout-ms n]
                                         ask the optional decision model typed noul, choice or score questions over a window
  drive --window N --goal "Open Appearance and switch to Dark" [--max-steps 8] [--threshold 0.8] [--shot|--no-shot] [--settle-ms 120] [--model M] [--local-only] [--timeout-ms n]
                                         run a bounded decision-model micro-loop for a short navigation sub-goal
  cdp --window N --method Page.navigate [--params '{"url":"..."}']
  batch --steps '[{"tool":"desktop_act","args":{"act":"click","window":123,"target":"point:100,50"},"requireEffect":true},{"tool":"desktop_act","args":{"act":"type","window":123,"text":"hello"}}]' [--continue-on-error]
                                        --hold-foreground focuses the first target before step one for inline edits
                                        --guard '{"goal":"..."}' runs a fast mid-batch plan_stale check between steps
                                        tookFocus reports the initial change, focusHeld marks steps using the hold,
                                        and focusRestored reports handback. A null means the helper did not report it
                                        several tool calls on one connection and one lease; --steps @file.json reads a file
                                        click or press before untargeted keys/type in that window stops on no_effect by default
                                        unless the step says already and focused: the field had the keyboard, where those keys go.
                                        already and selected still stops: a tab that was selected says nothing of where they go
                                        a click that says stillClosed stops there too, whatever its effect: the control still reads
                                        closed, so nothing shows where those keys would go
                                        a click by point or pointer event that only moved keyboard focus stops too: the keys would go
                                        wherever the keyboard is. Each of these stops names detail.reason click_unseen
                                        an action before such keys (not scroll_to), a choose or a menu command is held to the rule as well:
                                        it stops with that reason when it read back the other state, or changed nothing
                                        a step between the click and those keys changes nothing of it unless it places the keyboard:
                                        a focus, type or keys on an element. A scroll or a set_value takes none over
                                        type with method ax takes none over either, unless it says confirm: it writes no keyboard focus
                                        a click or a press between takes them over only by what it answers: keyboard target, or, with no
                                        word on the keyboard, a pointer click or a focus write (methodUsed other than ax). Where none
                                        does, a step before it that was not seen still holds the keys: the steps between are sent, the
                                        keys are not, and their own step says so (detail.keysHeld, detail.plannedOn names that step)
                                        a click that answers keyboard target passes: the app names its field as the one with the keyboard
                                        keys/type with a point in a window are untargeted too: the point is not clicked for them
                                        requireEffect false opts out, true rejects no_effect and incidental title or chrome changes
                                        "changed" rejects unknown too
                                        a state verb goes by the state it read back instead: the one it names passes both (already: true,
                                        or visible: true after scroll_to, which always asks), the other (checked: false after check) fails both
                                        --continue-on-error runs the steps after a failed one, except after input that went out and is not
                                        known to have done what was asked: delivery_unknown, wrong_field, focus_changed, an expect that
                                        a stop kept from being checked (detail.expect not_checked), a count in typedChars
                                        or combosSent, or error inconclusive. A step that a password field stopped (secure_field) ends it too
                                        so does a failed step that untargeted keys/type after it were planned on (a click, a press,
                                        a focus, type or keys on an element, a set_value, a set_field, an action but scroll_to, a choose,
                                        a menu command), whatever it sent: those keys are held back with or without it, and its error
                                        says so (detail.keysHeld). Give them an element as target, or send that step in a call of its own
                                        ok covers delivery and checks. unverified lists steps without observed changes,
                                        clicks that said stillClosed, and choices that said verified false
                                        a gone wait that never saw what it waited for is listed there too
                                        tools for steps include ${TOOLS.filter(t => t.name !== 'desktop_batch').map(t => t.name).join(', ')}
                                        expect goes on a step or its args. Batch --expect checks the final act or intent
                                        window "$new" or "$opened" waits for the one new same-owner window that stays after an act or intent
                                        one that closes again first is passed over; several that stay are refused with numbers and titles
                                        a step with "as": "w" is named: a later step writes "$w.window" or "$w.opened" as its window,
                                        "$w.ref" as its target (the one match of that desktop_ax search by exactName) or "$w.value" as its text
                                        one that names nothing fails its step with candidates. Keys with no target need a window number
                                        waitMs is bounded to 30000. AX also takes exact_name, wait_ms and max_bytes
                                        --compact-steps omits raw data and timing from successful acts. Failures keep their evidence
                                        use desktop_intent with verb and e.g. path "File>Export"
  note [--say "Press Save when ready"] [--window N --marks '[{"kind":"arrow","target":"ref:e12","text":"Click here","step":1}]']
       [--seconds n] | --clear
                                        show the person a subtitle, or marks (box, circle, arrow) that point at
                                        things in a window. no input is sent and no focus taken, and no look shows
                                        them. a mark's target is an act's, or "region":"x,y,w,h" as look's --crop.
                                        each call replaces this caller's last subtitle or marks. a mark follows its
                                        window and goes when its target is clicked, or after --seconds (60)
                                        shown: false says why the person cannot see a mark now, such as covered
  lease list|hold|release [--window N|foreground]
                                        release with no --window gives back everything the caller holds and answers
                                        released with how many that was. The caller's cursor then comes down at once,
                                        where a release of one window leaves it up for a while
  tools                                 the tool table shared with the MCP server
  call <tool> [--args '{...}']          run any tool with JSON arguments
  mcp [--structured-content off]        serve MCP on stdio (same as clara-screen-mcp). A result goes as a text block
                                        and as structuredContent. off sends the text alone, for a client that
                                        hands its model both (CLARA_SCREEN_STRUCTURED_CONTENT)

A target T is a name ("Save"), or ref:e12, point:120,40, shot:<id>:x,y, selector:#save, text:Save, or JSON.
A name fits a label that holds the words. exactName:Go Back, or '{"exactName":"Go Back","role":"button"}', is the whole
label of one element. A name that fits several elements of one kind acts on none, by any route: the error lists them,
each with its ref. The title bar's own close, minimize, zoom and full screen buttons (a read marks their lines titlebar)
answer to their whole label only. They give way to a control of that very name, and to a control that holds the words
in a sheet or dialog on top. They win no tie with another element of that whole name: both are listed, nothing is sent.
set_field and choose take a field or a dropdown that matches before them, and scroll_until never takes one for its text.
An act target P is ref:e12 (or e12), point:120,40 (or 120,40), shot:<id>:x,y, or JSON.
For a unique fresh AX match use --target "name:Go Back" or --target '{"exactName":"Go Back","role":"button"}'.
An act also takes the words of a name, as T does: --target text:back, or '{"name":"back"}',
'{"text":"back","role":"button"}' and '{"role":"AXSlider"}'. One element is acted on. Several, or none, are stale_ref
with detail.reason target_ambiguous or target_not_found. A name by any of these takes "in":"web": only what is inside
the window's web page.
point:x,y is in window points and shot:<id>:x,y in the pixels of that look: they differ on a retina display and in a
crop. A shot is refused as stale_shot once its window changed, you scrolled it, or its owner was seen using it: look
again. No refusal does not prove the picture is current. The owner is seen only in a window you hold, for 20 to 60 s
after your last act there, and never between two commands.

Options
  --socket <path|off>     helper socket (CLARA_SCREEN_SOCKET); off for a host with no helper
  --vla-url <ws://...>    pointer model endpoint, repeatable or comma separated (CLARA_SCREEN_VLA_URLS)
  --decision-url <url>    optional decision model endpoint: System One or Google Decisions API (CLARA_SCREEN_DECISION_URL)
  --decision-model <id>   decision model or alias (CLARA_SCREEN_DECISION_MODEL)
  --decision-dialect <d>  systemone or google (auto-inferred from URL; CLARA_SCREEN_DECISION_DIALECT)
  --decision-locality <l> local or hosted (default hosted; CLARA_SCREEN_DECISION_LOCALITY)
  --decision-key-env <v>  env var holding the decision API/Bearer key (CLARA_SCREEN_DECISION_KEY_ENV)
  --decision-local-url <u> optional local decision endpoint for localOnly calls (CLARA_SCREEN_DECISION_LOCAL_URL)
  --decision-local-model <id> local decision model or alias (CLARA_SCREEN_DECISION_LOCAL_MODEL)
  --decision-local-key-env <v> env var holding the local decision key (CLARA_SCREEN_DECISION_LOCAL_KEY_ENV)
  --decision-local-bundles <ids> comma-separated bundle ids pinned to local decision endpoints (CLARA_SCREEN_DECISION_LOCAL_BUNDLES)
  --cdp-url <url>         DevTools endpoint or page WebSocket (CLARA_SCREEN_CDP_URL); --cdp-window N binds it to a window
  --policy <file>         policy file (CLARA_SCREEN_POLICY, else ~/.config/clara-screen/policy.json)
  --profile <name>        override the default profile: readonly, supervised, concurrent, unattended
  --caller <id>           who is asking (CLARA_SCREEN_CALLER)
  --surface <name>        local-macos, headless-cdp, tart-vm, linux-wayland
  --help                  this text
  --colour <#rrggbb>      this caller's cursor colour (--color, CLARA_SCREEN_COLOUR); otherwise one of twelve,
                          fixed by the caller id, so agents sharing a screen are told apart (agent-1, agent-2
                          and so on each get another)
  --audit <file>          append the audit trail as JSON lines (CLARA_SCREEN_AUDIT)
  --shots-file <file|off> where shot ids are kept between commands (CLARA_SCREEN_SHOTS_FILE,
                          else ~/Library/Caches/clara-screen/shots.json); off keeps them in memory only
  --after-shot <on|off>   on takes a picture of the window after every act and intent of this command, or of the
                          server (CLARA_SCREEN_AFTER_SHOT): afterShot in the result has its shot and path, and
                          with --audit so does the act's line. A call to the server cannot turn it off. The
                          picture's file is removed after about an hour: copy what is to be kept
  --changed <on|off>      on asks every act, intent and batch of this command, or of the server
                          (CLARA_SCREEN_CHANGED), to say what changed: changed in the result has the lines of the
                          window's outline that appeared, are gone or were updated since this caller's last read
                          of it, in at most 1024 bytes and 500 ms. A call that says changed: false gets none, and
                          a batch gets one, at its end
  --compact               one-line JSON, which is the default unless stdout is a terminal
  --pretty                indented JSON, which is the default when stdout is a terminal
A value follows its option or is joined to it with =. The name of an option the command takes is a value only when
joined, as in --query=--offscreen: after a space it is that option, and the one before it is refused for want of a value.
`

const BOOLEAN = new Set(['clear', 'types', 'json', 'force', 'all', 'list', 'dry-run', 'on-screen-only', 'gone', 'loaded', 'lines', 'no-system-chrome', 'orient', 'look', 'no-reuse', 'new-tab', 'annotate', 'menubar', 'submit', 'confirm', 'foreground', 'user-active', 'user-idle', 'compact', 'pretty', 'help', 'skeleton', 'full', 'offscreen', 'fresh', 'warmup', 'trace', 'sensitive', 'activate', 'continue-on-error', 'compact-steps', 'hold-foreground', 'borrow-focus', 'shot', 'no-shot', 'no-ax', 'local-only'])
const REPEATED = new Set(['vla-url', 'harness'])
/** The options every command takes: the runtime's (runtimeOptionsFromArgv) and how the reply is printed. */
const EVERYWHERE = [...RUNTIME_OPTIONS, 'pretty', 'compact', 'help']
const POINTER_MODEL = ['roi', 'trace', 'no-progress-ms', 'no-progress-calls']
/** An aim given as an option of its own goes in --target, on the command whose target takes it. */
const AIMS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  window: ACTION_AS_KEY,
  act: Object.fromEntries(['ref', 'point', 'shot', 'shot-point', 'exact-name', 'role'].map(name => [name, 'target'])),
  intent: Object.fromEntries(['ref', 'point', 'shot', 'shot-point', 'name', 'exact-name', 'role', 'selector', 'description'].map(name => [name, 'target'])),
}
/** The word each command takes after its name. The others take none. */
const WORDS: Readonly<Record<string, string>> = {
  consent: 'list, accept or deny', window: 'the window number', policy: 'show, profiles or check', lease: 'list, hold or release', intent: 'the verb', act: 'the kind of act',
  call: 'the tool', open: 'the app', quit: 'the app', clipboard: 'read, write or copy', 'launch-at-login': 'status, on or off',
}
/** The options each command reads, beside those. install-skill checks its own. */
export const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  setup: ['json'], 'launch-at-login': [], version: [], tools: [], 'vla-check': [], mcp: ['structured-content'],
  health: ['force'], policy: ['class', 'window', 'bundle', 'user-active', 'user-idle', 'for', 'trust-tier'],
  consent: ['window'],
  windows: ['app', 'title-contains', 'on-screen-only', 'wait-ms', 'gone', 'lines', 'no-system-chrome', 'orient', 'look'], window: ['x', 'y', 'width', 'height', 'display', 'action'],
  open: ['app', 'url', 'no-reuse', 'new-tab', 'window', 'activate', 'timeout-ms', 'expect'], quit: ['app', 'timeout-ms'],
  look: ['window', 'out', 'annotate', 'edge', 'crop', 'quality'], 'read-text': ['window', 'crop', 'languages'],
  ax: ['window', 'query', 'role', 'exact-name', 'within', 'within-role', 'menubar', 'ref', 'skeleton', 'full', 'offscreen', 'in', 'fresh', 'max-bytes', 'wait-ms', 'gone', 'loaded'],
  intent: ['window', 'target', 'from', 'to', 'text', 'path', 'target-text', 'visual', 'container', 'strategy', 'hint', 'button', 'count', 'submit', 'direction', 'max-steps', 'step', 'timeout-ms', 'decision-threshold', 'expect', 'within', ...POINTER_MODEL],
  act: ['window', 'target', 'from', 'to', 'method', 'text', 'keys', 'name', 'dialog', 'dx', 'dy', 'unit', 'button', 'count', 'mods', 'confirm', 'sensitive', 'expect', 'settle-ms', 'borrow-focus', 'within'],
  vla: ['window', 'instruction', 'end-rule', 'foreground', 'timeout-ms', 'warmup', ...POINTER_MODEL],
  decide: ['window', 'questions', 'shot', 'annotate', 'no-ax', 'crop', 'context', 'model', 'local-only', 'timeout-ms'],
  drive: ['window', 'goal', 'max-steps', 'threshold', 'shot', 'no-shot', 'settle-ms', 'model', 'local-only', 'timeout-ms'],
  cdp: ['window', 'method', 'params'], batch: ['steps', 'expect', 'guard', 'continue-on-error', 'hold-foreground', 'compact-steps'],
  note: ['say', 'marks', 'window', 'seconds', 'clear'], lease: ['window'], call: ['args'], clipboard: ['window', 'text', 'types'],
}

class UsageError extends Error {}

interface Parsed { runtimeArgs: string[]; positional: string[]; flags: Record<string, string | boolean> }

function parse(argv: readonly string[]): Parsed {
  const runtimeArgs: string[] = [], positional: string[] = [], flags: Record<string, string | boolean> = {}
  // The options whose value is a word that begins like an option, as in `--query --offscreen`.
  const dashed: Array<[name: string, value: string]> = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--') || arg === '--') { positional.push(arg); continue }
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
    if (BOOLEAN.has(name)) {
      // A switch is on by being there. The word after it would be dropped, and a value that is not false read as true.
      const next = argv[i + 1]
      if (eq > 0 && !['true', 'false'].includes(arg.slice(eq + 1))) throw new UsageError(`--${name} expects true or false`)
      if (eq < 0 && (next === 'true' || next === 'false')) throw new UsageError(`--${name} is a switch and takes no value: ${next === 'true' ? 'write it alone' : 'leave it out'}, or write --${name}=${next}`)
      flags[name] = eq > 0 ? arg.slice(eq + 1) !== 'false' : true
      continue
    }
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i]
    // Last on the line, a misspelt switch has no value to take: say it is not one of the command's, as anywhere else.
    if (value === undefined) throw new UsageError(strayOption(positional[0] ?? '', { [name]: true }) ?? `--${name} needs a value`)
    // Keep repeated options, but never reparse a literal such as --query "--colour=red" as an option.
    if (SERVER_OPTIONS.includes(name)) runtimeArgs.push(`--${name}=${value}`)
    flags[name] = REPEATED.has(name) && typeof flags[name] === 'string' ? `${flags[name]},${value}` : value
    if (eq < 0 && value.startsWith('--')) dashed.push([name, value])
  }
  // An option left without its value took the next option as one: `ax --query --offscreen` searched for the words
  // "--offscreen". The bare name of an option the command takes is not a value, unless it is joined with `=`. Any
  // other word stays the value as written, and an option the command does not take is said to be that (strayOption).
  const command = positional[0] ?? ''
  if (Object.hasOwn(COMMAND_OPTIONS, command)) {
    const takes = [...COMMAND_OPTIONS[command]!, ...EVERYWHERE]
    for (const [name, value] of dashed) if (takes.includes(name) && takes.includes(value.slice(2))) throw new UsageError(optionAsValue(name, value, command))
  }
  return { runtimeArgs, positional, flags }
}

/**
 * What is wrong with an option the command does not take, if it was given one. Read as a value or left unread, it
 * would run something else than was typed: `windows --apps Notes` lists every window, and a misspelt `--profile`
 * runs under the default one.
 */
function strayOption(command: string, flags: Parsed['flags']): string | undefined {
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) return undefined
  const takes = COMMAND_OPTIONS[command]!
  const { stray, more } = strayKeys(Object.keys(flags), [...takes, ...EVERYWHERE], Object.hasOwn(AIMS, command) ? AIMS[command] : {})
  if (!stray.length) return undefined
  const named = stray.map(([name, near]) => near ? `--${name} (did you mean --${near}?)` : `--${name}`).join(', ')
  return `${command} does not take ${named}${more ? ` and ${more} more` : ''}. It takes ${takes.length ? takes.map(name => `--${name}`).join(', ') + ' and' : 'only'} the options every command does`
}

/**
 * What is wrong with a word the command does not take, if it was given one. Left unread, it ran something else
 * than was typed: `windows Notes` listed every window, and so did `call desktop_windows '{"app":"Notes"}'`.
 */
function strayWords(command: string, words: readonly string[], flags: Parsed['flags']): string | undefined {
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) return undefined
  if ((command === 'open' || command === 'quit') && flags.app !== undefined) return words.length ? `${command} takes the app as --app or as one word after it, not both` : undefined
  const word = Object.hasOwn(WORDS, command) ? WORDS[command] : undefined
  const extra = words.slice(word ? 1 : 0)
  if (!extra.length) return undefined
  const named = extra.slice(0, 3).map(w => w.length > 40 ? `${w.slice(0, 40)}...` : w).join(' ') + (extra.length > 3 ? ` and ${extra.length - 3} more` : '')
  const instead = command === 'windows' ? '. Filter by app with --app' : command === 'call' ? ". The tool's arguments go in --args '{...}'" : ''
  return `${command} takes ${word ? `one word after it, ${word}` : 'no word after it'}, not ${named}${instead}`
}

const text = (flags: Parsed['flags'], name: string): string | undefined => typeof flags[name] === 'string' ? flags[name] : undefined

function installOptions({ positional, flags }: Parsed) {
  if (positional.length !== 1) throw new UsageError('install-skill takes options only')
  for (const name of Object.keys(flags)) {
    if (!['home', 'harness', 'all', 'list', 'dry-run', 'force', 'compact', 'pretty', 'json', 'socket'].includes(name)) {
      throw new UsageError(`unknown install-skill option --${name}`)
    }
  }
  const home = text(flags, 'home') ?? homedir()
  if (!home.trim() || home.startsWith('--')) throw new UsageError('--home needs a directory')
  if (text(flags, 'socket')?.startsWith('--')) throw new UsageError('--socket needs a path or off')
  const harnesses = text(flags, 'harness')?.split(',').map(value => {
    const harness = HARNESSES.find(name => name === value.trim())
    if (!harness) throw new UsageError(`--harness expects names from ${HARNESSES.join(', ')}`)
    return harness
  })
  if (harnesses && flags.all) throw new UsageError('choose --harness or --all')
  if (flags.list && flags['dry-run']) throw new UsageError('choose --list or --dry-run')
  return { home, harnesses: harnesses && [...new Set(harnesses)], all: !!flags.all, list: !!flags.list, dryRun: !!flags['dry-run'], force: !!flags.force }
}

const number = (flags: Parsed['flags'], name: string): number | undefined => {
  const v = text(flags, name)
  if (v === undefined) return undefined
  // Nothing, or a blank, is not a number: Number reads it as 0, which is a count, a wait or a window of its own.
  const n = Number(v)
  if (!v.trim() || !Number.isFinite(n)) throw new UsageError(`--${name} must be a number`)
  return n
}
const json = (value: string, name: string): unknown => { try { return JSON.parse(value) } catch { throw new UsageError(`--${name} must be JSON`) } }
function usage<T>(parse: () => T): T {
  try { return parse() } catch (error) {
    if (!(error instanceof ScreenRefusal)) throw error
    const message = error.message.replace(/^noProgress\.windowMs/, 'no-progress-ms').replace(/^noProgress\.minCalls/, 'no-progress-calls')
    throw new UsageError(`--${message}`)
  }
}

/** An intent target: a name, `ref:`, `point:`, `shot:`, `selector:`, `text:` or JSON. The tool reads the same spellings. */
function target(value: string | undefined, name: string): unknown {
  if (value === undefined) return undefined
  return usage(() => intentTargetOf(value.startsWith('{') ? json(value, name) : value, name))
}

/** An act target: `ref:e12`, a bare ref, `point:x,y`, `x,y`, `shot:<id>:x,y`, or JSON. */
function actTarget(value: string | undefined, name: string): unknown {
  if (value === undefined) return undefined
  return usage(() => actTargetOf(value.startsWith('{') ? json(value, name) : value, name))
}

const defined = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))

/**
 * `--keys` as the helper splits a sequence (Keys.splitSequence): commas and spaces separate the combinations, and a
 * comma straight after a plus, or alone, is the comma key. `cmd+,` is one combination and `cmd+a,cmd+c` is two.
 */
function keySequence(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  if (value.trim() === ',') return [',']
  const keys: string[] = []
  let key = ''
  for (const ch of value) {
    if (' \t\n'.includes(ch) || (ch === ',' && !key.endsWith('+'))) { if (key) keys.push(key); key = '' } else key += ch
  }
  if (key) keys.push(key)
  return keys
}

/** `--settle-ms`. An empty value is refused: read as the 0 that Number makes of it, it would turn the wait off. */
function settleFlag(flags: Parsed['flags']): number | undefined {
  if (text(flags, 'settle-ms')?.trim() === '') throw new UsageError('--settle-ms must be a number')
  return number(flags, 'settle-ms')
}

function vlaFlags(flags: Parsed['flags']) {
  const roi = text(flags, 'roi')?.trim()
  const windowMs = number(flags, 'no-progress-ms'), minCalls = number(flags, 'no-progress-calls')
  const noProgress = windowMs === undefined && minCalls === undefined ? undefined : defined({ windowMs, minCalls })
  return usage(() => vlaControls({ roi: roi?.startsWith('{') ? json(roi, 'roi') : roi, trace: flags.trace, noProgress }))
}

/** A command line as a tool call. */
export function toolCall(positional: readonly string[], flags: Parsed['flags']): { name: string; args: Record<string, unknown> } {
  const [command, sub] = positional
  // `foreground` names the one lease that is not a window.
  const window = text(flags, 'window') === 'foreground' ? undefined : number(flags, 'window')
  const condition = text(flags, 'expect')
  const expect = condition === undefined ? undefined : json(condition, 'expect')
  switch (command) {
    case 'health': return { name: 'desktop_health', args: defined({ force: flags.force }) }
    case 'window': {
      if (!sub || !/^\d+$/.test(sub)) throw new UsageError('window needs a native window number')
      const display = text(flags, 'display')
      return { name: 'desktop_window', args: defined({ window: Number(sub), x: number(flags, 'x'), y: number(flags, 'y'),
        width: number(flags, 'width'), height: number(flags, 'height'),
        display: display === 'main' || display === 'secondary' ? display : number(flags, 'display'), action: text(flags, 'action') }) }
    }
    case 'clipboard': return { name: 'desktop_clipboard', args: defined({ action: sub, window, text: text(flags, 'text'), includeTypes: flags.types }) }
    case 'consent':
      if (!sub || !['list', 'accept', 'deny'].includes(sub)) throw new UsageError('consent needs list, accept or deny')
      if (flags.window !== undefined && window === undefined) throw new UsageError('consent needs a native window number')
      return { name: 'desktop_consent', args: defined({ action: sub, window }) }
    case 'windows': return { name: 'desktop_windows', args: defined({ app: text(flags, 'app'), titleContains: text(flags, 'title-contains'), lines: flags.lines, systemChrome: flags['no-system-chrome'] ? false : undefined, onScreenOnly: flags['on-screen-only'], waitMs: number(flags, 'wait-ms'), gone: flags.gone, orient: flags.orient, look: flags.look }) }
    case 'policy': {
      const action = sub ?? 'show'
      const userActive = flags['user-active'] ? true : flags['user-idle'] ? false : undefined
      // A window that is not a number is refused here: `foreground` names a lease, and no window to decide for.
      return { name: 'desktop_policy', args: defined({ action, actionClass: text(flags, 'class'), window: number(flags, 'window'), bundle: text(flags, 'bundle'), userActive, caller: text(flags, 'for'), trustTier: text(flags, 'trust-tier') }) }
    }
    case 'look': {
      const crop = text(flags, 'crop')
      return { name: 'desktop_look', args: defined({ window, out: text(flags, 'out'), edge: number(flags, 'edge'), crop: crop === undefined ? undefined : usage(() => cropOf(crop.startsWith('{') ? json(crop, 'crop') : crop)), quality: number(flags, 'quality'), annotate: flags.annotate }) }
    }
    case 'read-text': {
      const crop = text(flags, 'crop')
      const languages = text(flags, 'languages')?.split(',').map(s => s.trim()).filter(Boolean)
      if (flags.languages !== undefined && !languages?.length) throw new UsageError('--languages needs language names such as ja-JP,ko-KR')
      return { name: 'desktop_read_text', args: defined({ window, crop: crop === undefined ? undefined : usage(() => cropOf(crop.startsWith('{') ? json(crop, 'crop') : crop)), languages }) }
    }
    case 'ax': return { name: 'desktop_ax', args: defined({ window, query: text(flags, 'query'), role: text(flags, 'role'), ref: text(flags, 'ref'), exactName: text(flags, 'exact-name'), within: text(flags, 'within'), withinRole: text(flags, 'within-role'), menubar: flags.menubar, skeleton: flags.skeleton, full: flags.full, offscreen: flags.offscreen, in: text(flags, 'in'), gone: flags.gone, loaded: flags.loaded, fresh: flags.fresh, waitMs: number(flags, 'wait-ms'), maxBytes: number(flags, 'max-bytes') }) }
    case 'intent': {
      if (!sub) throw new UsageError('intent needs a verb: click, drag, set_field, menu, scroll_until or choose')
      const path = text(flags, 'path')
      const rawWithin = text(flags, 'within')
      const withinScope = rawWithin === undefined ? undefined : rawWithin.startsWith('{') ? json(rawWithin, 'within') : rawWithin
      let intentTarget = target(text(flags, 'target'), 'target')
      if (withinScope !== undefined) {
        if (intentTarget === undefined) throw new UsageError('--within goes with --target')
        const base = typeof intentTarget === 'string' ? { name: intentTarget } : (intentTarget as Record<string, unknown>)
        intentTarget = usage(() => intentTargetOf({ ...base, within: withinScope }, 'target'))
      }
      return {
        name: 'desktop_intent',
        args: defined({
          ...vlaFlags(flags), verb: sub.replace(/-/g, '_'), window, expect, target: intentTarget, from: target(text(flags, 'from'), 'from'), to: target(text(flags, 'to'), 'to'),
          text: text(flags, 'text'), path: path === undefined ? undefined : path.startsWith('[') ? json(path, 'path') : menuPathOf(path),
          targetText: text(flags, 'target-text'), visual: text(flags, 'visual'), container: target(text(flags, 'container'), 'container'), strategy: text(flags, 'strategy'), hint: text(flags, 'hint'),
          button: text(flags, 'button'), count: number(flags, 'count'), submit: flags.submit, direction: text(flags, 'direction'), maxSteps: number(flags, 'max-steps'), step: number(flags, 'step'), timeoutMs: number(flags, 'timeout-ms'), decisionThreshold: number(flags, 'decision-threshold'),
        }),
      }
    }
    case 'act': {
      if (!sub) throw new UsageError('act needs a kind: press, action, click, drag, scroll, type, keys, set_value, focus or dialog')
      if (text(flags, 'target') !== undefined && text(flags, 'from') !== undefined) throw new UsageError('act takes --target or --from, another name for it, not both')
      if (text(flags, 'from') !== undefined && sub !== 'drag') throw new UsageError(`act ${sub} does not take --from, the start of a drag. Aim with --target`)
      const rawWithin = text(flags, 'within')
      const withinScope = rawWithin === undefined ? undefined : rawWithin.startsWith('{') ? json(rawWithin, 'within') : rawWithin
      const aimKey = text(flags, 'target') !== undefined ? 'target' : 'from'
      let actAim = actTarget(text(flags, 'target') ?? text(flags, 'from'), aimKey)
      if (withinScope !== undefined) {
        if (actAim === undefined) throw new UsageError('--within goes with --target')
        actAim = usage(() => actTargetOf({ ...(actAim as Record<string, unknown>), within: withinScope }, aimKey))
      }
      return {
        name: 'desktop_act',
        args: defined({
          // `--from` is what intent drag calls the start, so act takes it too.
          act: sub.replace(/-/g, '_'), window, expect, target: actAim, to: actTarget(text(flags, 'to'), 'to'), method: text(flags, 'method'),
          text: text(flags, 'text'), keys: keySequence(text(flags, 'keys')), name: text(flags, 'name'), dialog: text(flags, 'dialog'), dx: number(flags, 'dx'), dy: number(flags, 'dy'),
          unit: text(flags, 'unit'), button: text(flags, 'button'), count: number(flags, 'count'), confirm: flags.confirm, sensitive: flags.sensitive, borrowFocus: flags['borrow-focus'],
          mods: text(flags, 'mods')?.split(',').map(s => s.trim()).filter(Boolean),
          settleMs: settleFlag(flags),
        }),
      }
    }
    case 'vla': return { name: 'desktop_vla', args: defined({ ...vlaFlags(flags), window, instruction: text(flags, 'instruction'), endRule: text(flags, 'end-rule'), timeoutMs: number(flags, 'timeout-ms'), foreground: flags.foreground, warmup: flags.warmup }) }
    case 'decide': {
      const raw = text(flags, 'questions')
      if (!raw) throw new UsageError('decide needs --questions, a JSON object of typed questions')
      const questions = json(raw, 'questions')
      const crop = text(flags, 'crop')
      const ctxRaw = text(flags, 'context')
      const context = ctxRaw === undefined ? undefined : (ctxRaw.startsWith('{') || ctxRaw.startsWith('[') ? json(ctxRaw, 'context') : ctxRaw)
      return {
        name: 'desktop_decide',
        args: defined({
          window,
          questions,
          includeAx: flags['no-ax'] ? false : undefined,
          includeShot: flags.shot ? true : undefined,
          annotate: flags.annotate ? true : undefined,
          crop: crop === undefined ? undefined : usage(() => cropOf(crop.startsWith('{') ? json(crop, 'crop') : crop)),
          context,
          model: text(flags, 'model'),
          localOnly: flags['local-only'] ? true : undefined,
          timeoutMs: number(flags, 'timeout-ms'),
        }),
      }
    }
    case 'drive': {
      const goal = text(flags, 'goal')
      if (!goal) throw new UsageError('drive needs --goal, a short navigation sub-goal')
      if (flags.shot && flags['no-shot']) throw new UsageError('drive takes --shot or --no-shot, not both')
      return {
        name: 'desktop_drive',
        args: defined({
          window,
          goal,
          maxSteps: number(flags, 'max-steps'),
          threshold: number(flags, 'threshold'),
          includeShot: flags.shot ? true : flags['no-shot'] ? false : undefined,
          settleMs: number(flags, 'settle-ms'),
          model: text(flags, 'model'),
          localOnly: flags['local-only'] ? true : undefined,
          timeoutMs: number(flags, 'timeout-ms'),
        }),
      }
    }
    case 'open': return { name: 'desktop_open', args: defined({ app: text(flags, 'app') ?? sub, url: text(flags, 'url'), reuse: flags['no-reuse'] ? false : undefined, newTab: flags['new-tab'] ? true : undefined, window: number(flags, 'window'), activate: flags.activate, timeoutMs: number(flags, 'timeout-ms'), expect }) }
    case 'quit': return { name: 'desktop_quit', args: defined({ app: text(flags, 'app') ?? sub, timeoutMs: number(flags, 'timeout-ms') }) }
    case 'batch': {
      const given = text(flags, 'steps')
      if (!given) throw new UsageError('batch needs --steps, a JSON list of {tool, args} or @file.json')
      let source = given
      if (given.startsWith('@')) { try { source = readFileSync(given.slice(1), 'utf8') } catch (error) { throw new UsageError(`--steps: cannot read ${given.slice(1)} (${(error as Error).message})`) } }
      const steps = json(source, 'steps')
      if (!Array.isArray(steps)) throw new UsageError('--steps must be a JSON list')
      const rawGuard = text(flags, 'guard')
      const guard = rawGuard === undefined ? undefined : json(rawGuard, 'guard')
      return { name: 'desktop_batch', args: defined({ steps, expect, guard, compact: flags['compact-steps'], holdForeground: flags['hold-foreground'], continueOnError: flags['continue-on-error'] }) }
    }
    case 'cdp': { const params = text(flags, 'params'); return { name: 'desktop_cdp', args: defined({ window, method: text(flags, 'method'), params: params ? json(params, 'params') : undefined }) } }
    case 'note': { const marks = text(flags, 'marks'); return { name: 'desktop_note', args: defined({ say: text(flags, 'say'), marks: marks === undefined ? undefined : json(marks, 'marks'), window, seconds: number(flags, 'seconds'), clear: flags.clear }) } }
    case 'lease': { const w = text(flags, 'window'); return { name: 'desktop_lease', args: defined({ action: sub ?? 'list', window: w === 'foreground' ? w : window }) } }
    case 'call': {
      if (!sub) throw new UsageError(`call needs a tool: ${TOOLS.map(t => t.name).join(', ')}`)
      const args = text(flags, 'args')
      return { name: sub, args: args ? json(args, 'args') as Record<string, unknown> : {} }
    }
    default: throw new UsageError(command ? `unknown command ${command}` : 'a command is needed')
  }
}

/** Probes the pointer model and nothing else, so it works on a host with no helper at all. */
async function vlaCheck(urls: string[]): Promise<{ report: unknown; available: boolean }> {
  const vla = new VlaBackend({ endpoints: urls })
  const health = await vla.health({ force: true })
  const status = vla.status()
  return {
    available: health.available,
    report: {
      configured: status.configured, available: health.available, ...(health.reason ? { reason: health.reason } : {}),
      endpoints: status.endpoints.map(e => ({ url: e.url, available: e.circuit === 'closed' && e.lastOkAt !== undefined, ...(e.model ? { model: e.model } : {}), ...(e.controlHz ? { controlHz: e.controlHz } : {}), ...(e.latencyMs !== undefined ? { latencyMs: e.latencyMs } : {}), ...(e.lastError ? { error: e.lastError } : {}) })),
      fallback: `without a pointer model, intents use ${BACKEND_IDS.filter(b => b !== 'vla').join(', ')}`,
    },
  }
}

const toStdout = (line: string): void => { process.stdout.write(line + '\n') }
/** What a command that did not go through prints: the refusal as it is, or the error's own words. */
const failure = (error: unknown): { error: unknown } => ({ error: error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) } })

/** `terminal` says a person is reading the output. Default: this process writes to stdout and stdout is a terminal. */
export async function main(argv: readonly string[], out: (line: string) => void = toStdout, err: (line: string) => void = line => process.stderr.write(line + '\n'),
                           locations = { system: '/Applications', user: join(homedir(), 'Applications') }, terminal: boolean = out === toStdout && process.stdout.isTTY === true): Promise<number> {
  let parsed: Parsed
  try { parsed = parse(argv) } catch (error) { err(`clara-screen: ${(error as Error).message}`); return 2 }
  const { positional, flags } = parsed
  // One line for a program, indented for a person. --compact and --pretty say which. Unsaid, a terminal is a person.
  const indented = flags.pretty === true || flags.compact === false || (flags.pretty === undefined && flags.compact === undefined && terminal)
  const print = (value: unknown): void => out(indented ? JSON.stringify(value, null, 2) : JSON.stringify(value))
  const command = positional[0]
  if (flags.help || !command || command === 'help') { (command || flags.help ? out : err)(USAGE); return command || flags.help ? 0 : 2 }
  const stray = strayOption(command, flags) ?? strayWords(command, positional.slice(1), flags)
  const wrong = stray ?? (typeof flags.compact === 'boolean' && flags.compact === flags.pretty ? 'choose --compact or --pretty'
    : undefined)
  if (wrong) { err(`clara-screen: ${wrong}`); err('Run clara-screen help for the commands.'); return 2 }
  let options
  try { options = runtimeOptionsFromArgv(parsed.runtimeArgs) } catch (error) { err(`clara-screen: ${(error as Error).message}`); return 2 }
  if (command === 'setup' || command === 'launch-at-login') {
    const executable = 'Clara Screen.app/Contents/MacOS/clara-screen'
    const native = [locations.system, locations.user].map(dir => join(dir, executable)).find(existsSync)
    if (!native) {
      print({ ok: false, ready: false, error: 'Install Clara Screen.app in Applications first.' })
      return 1
    }
    const args = command === 'launch-at-login' ? positional : flags.json ? ['setup', '--json'] : ['setup']
    // The installed app's own program opens the app when it is not running, and an app keeps what it was started
    // with. So it is given what an app the session starts is given: who the person is and how text is written,
    // and nothing else of whoever runs this command.
    const result = spawnSync(native, args, { encoding: 'utf8', timeout: 25000, env: launchEnvironment() })
    if (result.stdout) {
      try { print(JSON.parse(result.stdout)) } catch {
        print({ ok: false, error: 'Invalid JSON from the installed app.' })
        return 1
      }
    } else print({ ok: false, error: result.error?.message ?? (result.stderr || 'Setup failed') })
    return result.status ?? 1
  }
  if (command === 'version') { out(VERSION); return 0 }
  if (command === 'tools') { print({ tools: TOOLS }); return 0 }

  try {
    if (command === 'install-skill') {
      const report = installSkill(installOptions(parsed))
      print(report)
      return report.ok ? 0 : 1
    }
    if (command === 'vla-check') {
      const urls = options.vlaUrls ?? (process.env.CLARA_SCREEN_VLA_URLS ?? '').split(',').map(s => s.trim()).filter(Boolean)
      const { report, available } = await vlaCheck(urls)
      print(report)
      return available ? 0 : 1
    }
    if (command === 'mcp') { await serveStdio(await createRuntime(options)); return 0 }
    const call = toolCall(positional, flags)
    const runtime = await createRuntime(options)
    try {
      let result: unknown
      try { result = await callTool(runtime, call.name, call.args) } catch (error) {
        if (error instanceof UsageError || error instanceof OptionError) throw error
        // A command that ends in a refusal leaves its pages as any other does, and says so beside the refusal.
        print({ ...failure(error), ...await exitDialogs(runtime) })
        return 1
      }
      const left = await exitDialogs(runtime)
      print(result && typeof result === 'object' && !Array.isArray(result) ? { ...result, ...left } : result)
      return toolFailed(call.name, result) ? 1 : 0
    } finally { await closeRuntime(runtime) }
  } catch (error) {
    if (error instanceof UsageError || error instanceof OptionError) { err(`clara-screen: ${error.message}`); err('Run clara-screen help for the commands.'); return 2 }
    // Stdout is the protocol's channel: why the server did not start goes to stderr, as clara-screen-mcp says it.
    if (command === 'mcp') { err(`clara-screen: ${error instanceof Error ? error.message : String(error)}`); err('The MCP server did not start.'); return 1 }
    print(failure(error))
    return 1
  }
}

if (import.meta.main) {
  process.title = 'clara-screen'
  // A reader such as head can finish first. Let main close the runtime and keep its exit status.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
    process.stderr.write(`clara-screen: ${error instanceof Error ? error.stack : String(error)}\n`)
    process.exitCode = 1
  })
}
