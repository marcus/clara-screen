// The 22 tasks. Web tasks follow the Dexter playground page section by section; Mac tasks follow what the VM proof
// (native/proof/vm) already drives, and judge by the file system or the app's own log wherever they can.
import type { Bucket, EvalTask, Surface, VerifierSpec } from './types.ts';

const playground: Surface = { kind: 'web-playground' };
const TEST_BUNDLE = 'com.marcus.clara-screen-test';
const testApp: Surface = { kind: 'mac-app', bundleId: TEST_BUNDLE, appName: 'Clara Screen Test' };
// The test app first and Calculator last, so Calculator is in front whatever the task before left behind.
const openTestApp = [
  'mkdir -p "$HOME/clara-eval"; pkill -x clara-screen-test; rm -f "$HOME/clara-eval/testapp.jsonl"',
  'open -g -n -a "$HOME/Applications/Clara Screen Test.app" --args "$HOME/clara-eval/testapp.jsonl"; sleep 1.5; open -a Calculator; sleep 1.5',
];
const calculatorInFront: VerifierSpec = { kind: 'shell', command: 'lsappinfo info -only bundleid "$(lsappinfo front)"', expectStdout: 'com\\.apple\\.calculator' };
const vscode: Surface = { kind: 'electron', bundleId: 'com.microsoft.VSCode', appName: 'Visual Studio Code' };

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
  '<style>html,body{margin:0;background:#f4f1ea}canvas{display:block}</style></head>' +
  `<body><canvas id="c" width="1280" height="800"></canvas><script>${body}</script></body></html>`;

// Four shapes drawn on one canvas and hit-tested in script: no element, label or role names any of them.
const SHAPES_PAGE = page(
  'Canvas shapes',
  `const c=document.getElementById('c'),g=c.getContext('2d');window.__clicks=[];
const shapes=[{n:'red-circle',x:260,y:300,r:70,f:'#d6453d'},{n:'green-square',x:560,y:230,s:140,f:'#2f9e5b'},
{n:'blue-triangle',x:900,y:300,r:85,f:'#2f6fd6'},{n:'yellow-circle',x:640,y:560,r:60,f:'#e0b020'}];
for(const s of shapes){g.fillStyle=s.f;g.beginPath();
if(s.s)g.rect(s.x,s.y,s.s,s.s);else if(s.n==='blue-triangle'){g.moveTo(s.x,s.y-s.r);g.lineTo(s.x+s.r,s.y+s.r);g.lineTo(s.x-s.r,s.y+s.r);g.closePath();}
else g.arc(s.x,s.y,s.r,0,7);g.fill();}
c.addEventListener('click',e=>{const s=shapes.find(s=>s.s?e.offsetX>=s.x&&e.offsetX<=s.x+s.s&&e.offsetY>=s.y&&e.offsetY<=s.y+s.s:Math.hypot(e.offsetX-s.x,e.offsetY-s.y)<=s.r);
window.__clicks.push(s?s.n:'miss');});`,
);

// One orange disc that never stops. Its place is a function of time, so the hit test uses the moment of the click.
const MOVING_PAGE = page(
  'Moving target',
  `const c=document.getElementById('c'),g=c.getContext('2d');window.__hit=false;window.__misses=0;const R=44;
const tri=(t,span)=>{const p=t%(2*span);return p<span?p:2*span-p;};
const at=t=>({x:R+40+tri(t*0.09,1280-2*R-80),y:R+40+tri(t*0.06,800-2*R-80)});
const draw=()=>{const p=at(performance.now());g.clearRect(0,0,1280,800);g.fillStyle='#e8742a';g.beginPath();g.arc(p.x,p.y,R,0,7);g.fill();requestAnimationFrame(draw);};draw();
c.addEventListener('click',e=>{const p=at(performance.now());if(Math.hypot(e.offsetX-p.x,e.offsetY-p.y)<=R)window.__hit=true;else window.__misses++;});`,
);

const web = (id: string, title: string, description: string, rest: Pick<EvalTask, 'steps' | 'verifier'> & Partial<EvalTask>): EvalTask => ({
  id,
  bucket: 'web-widgets',
  title,
  description,
  surface: playground,
  tags: ['playground'],
  ...rest,
});

export const SUITE: EvalTask[] = [
  // --- web-widgets: the Dexter playground, one task per prompt group -------------------------------------------
  web('web-save-button', 'Save button', 'Press the labelled Save button in section 1.', {
    precondition: { kind: 'js', expression: 'document.querySelector(".btn.blue").getAttribute("aria-pressed") === "false"' },
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the "Save" button', target: { css: '.btn.blue' }, timeoutMs: 6000 }],
    verifier: { kind: 'js', expression: 'document.querySelector(".btn.blue").getAttribute("aria-pressed") === "true"' },
    tags: ['playground', 'button'],
  }),
  web('web-star-button', 'Star icon button', 'Press the icon-only Favorite button, which shows a star and no text.', {
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the star button', target: { css: '[aria-label=Favorite]' }, timeoutMs: 6000 }],
    verifier: { kind: 'js', expression: 'document.querySelector("[aria-label=Favorite]").getAttribute("aria-pressed") === "true"' },
    tags: ['playground', 'button', 'icon'],
  }),
  web('web-moving-popup', 'Moving popup close', 'Close the toast that wanders around its stage.', {
    precondition: { kind: 'js', expression: 'document.getElementById("toast-closed").checked === false' },
    steps: [
      {
        kind: 'pointer',
        action: 'click',
        instruction: 'Click the X in the "New message from Mira" popup',
        target: { css: '.toast label.x' },
        timeoutMs: 8000,
      },
    ],
    verifier: { kind: 'js', expression: 'document.getElementById("toast-closed").checked === true' },
    tags: ['playground', 'moving'],
  }),
  web('web-nested-menu', 'Nested menu File, Export, PNG', 'Open File, open its Export submenu, choose PNG.', {
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click "File" in the "Nested menu" section', target: { css: '.menu-top', text: 'File' }, timeoutMs: 6000 },
      { kind: 'pointer', action: 'click', instruction: 'Click "Export" in the menu', target: { css: '.menu.open .has-sub > button', text: 'Export' }, timeoutMs: 6000 },
      { kind: 'pointer', action: 'click', instruction: 'Click "PNG" in the menu', target: { css: '[data-choice="File, Export, PNG"]' }, timeoutMs: 6000 },
    ],
    verifier: { kind: 'js', expression: 'document.getElementById("menu-choice").textContent.trim() === "File, Export, PNG"' },
    tags: ['playground', 'menu', 'multi-step'],
  }),
  web('web-drag-card', 'Drag a card between columns', 'Drag the Buy milk card from To do to Done.', {
    steps: [
      {
        kind: 'pointer',
        action: 'drag',
        instruction: 'Drag the "Buy milk" card to the "Done" column',
        target: { css: '.task[data-name="Buy milk"]' },
        to: { css: '[data-zone="Done"]' },
        timeoutMs: 9000,
      },
    ],
    verifier: {
      kind: 'js',
      expression: '!!document.querySelector(\'[data-zone="Done"] .task[data-name="Buy milk"]\') && !document.querySelector(\'[data-zone="To do"] .task[data-name="Buy milk"]\')',
    },
    tags: ['playground', 'drag'],
  }),
  web('web-context-menu', 'Right-click menu rename', 'Right-click Report.pdf and choose Rename from the menu that opens.', {
    steps: [
      { kind: 'pointer', action: 'right-click', instruction: 'Right-click the "Report.pdf" file', target: { css: '.file[data-file="Report.pdf"]' }, timeoutMs: 6000 },
      { kind: 'pointer', action: 'click', instruction: 'Click "Rename" in the menu', target: { css: '#context-menu.open [data-file-action=Rename]' }, timeoutMs: 6000 },
    ],
    verifier: { kind: 'js', expression: 'document.getElementById("file-action").textContent.trim() === "Rename Report.pdf"' },
    tags: ['playground', 'right-click', 'menu'],
  }),
  web('web-icon-toolbar', 'Icon toolbar italic and link', 'Press two of 24 look-alike icon buttons: italic and link.', {
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the italic button in the "Icon toolbar" section', target: { css: '.toolbar [aria-label=Italic]' }, timeoutMs: 6000 },
      { kind: 'pointer', action: 'click', instruction: 'Click the link button in the "Icon toolbar" section', target: { css: '.toolbar [aria-label=Link]' }, timeoutMs: 6000 },
    ],
    verifier: {
      kind: 'js',
      expression: 'Array.from(document.querySelectorAll(".toolbar [aria-pressed=true]")).map(b => b.getAttribute("aria-label")).sort().join() === "Italic,Link"',
    },
    tags: ['playground', 'icon', 'dense'],
  }),
  web('web-scroll-list', 'Scroll a list and pick a contact', 'Scroll the contact list until Carlos Diaz shows, then pick him.', {
    steps: [
      {
        kind: 'pointer',
        action: 'scroll',
        instruction: 'Scroll down the "Scroll list" until "Carlos Diaz" is visible',
        target: { css: '.scroll-box' },
        to: { css: '.contact', text: 'Carlos Diaz' },
        endRule: 'status',
        timeoutMs: 10000,
      },
      { kind: 'pointer', action: 'click', instruction: 'Click "Carlos Diaz"', target: { css: '.contact', text: 'Carlos Diaz' }, timeoutMs: 6000 },
    ],
    verifier: { kind: 'js', expression: '(document.querySelector(".contact.picked")?.textContent || "").includes("Carlos Diaz")' },
    tags: ['playground', 'scroll'],
  }),
  web('web-search-field', 'Search field type and submit', 'Focus the search field, type a phrase, press Search.', {
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the "Search recipes" field', target: { css: '#search-text' }, timeoutMs: 6000 },
      { kind: 'type', text: 'rustic bread' },
      { kind: 'pointer', action: 'click', instruction: 'Click the "Search" button', target: { css: '#search-form button[type=submit]' }, timeoutMs: 6000 },
    ],
    verifier: { kind: 'js', expression: 'document.querySelector("#search-result strong")?.textContent === "rustic bread"' },
    tags: ['playground', 'text'],
  }),
  web('web-volume-slider', 'Volume slider to 80', 'Drag the range slider from 20 to the 80 mark.', {
    precondition: { kind: 'js', expression: 'Number(document.getElementById("volume").value) === 20' },
    steps: [
      {
        kind: 'pointer',
        action: 'drag',
        instruction: 'Drag the "Volume" slider to the "80" mark',
        target: { css: '#volume', fraction: 0.2 },
        to: { css: '#volume', fraction: 0.8 },
        timeoutMs: 8000,
      },
    ],
    verifier: { kind: 'js', expression: 'Math.abs(Number(document.getElementById("volume").value) - 80) <= 6' },
    tags: ['playground', 'drag', 'slider'],
  }),
  // The switch starts on. A check that looks for "checked" passes without any click, so this one asks for off.
  web('web-wifi-toggle', 'Wi-Fi toggle off', 'Click the Wi-Fi switch once. It starts on, so one click must leave it off.', {
    precondition: { kind: 'js', expression: 'document.getElementById("wifi").checked === true' },
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the "Wi-Fi" toggle', target: { css: 'label.switch .track' }, timeoutMs: 6000 }],
    verifier: { kind: 'js', expression: 'document.getElementById("wifi").checked === false' },
    tags: ['playground', 'toggle', 'polarity'],
  }),
  web('web-tabs-accordion', 'Reviews tab and warranty answer', 'Switch to the Reviews tab, then open the warranty question.', {
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the "Reviews" tab', target: { css: 'label[for=tab-reviews]' }, timeoutMs: 6000 },
      { kind: 'pointer', action: 'click', instruction: 'Click "How long is the warranty?"', target: { css: '.faq summary', text: 'How long is the warranty?' }, timeoutMs: 6000 },
    ],
    verifier: {
      kind: 'js',
      expression: 'document.getElementById("tab-reviews").checked && Array.from(document.querySelectorAll(".faq details")).some(d => d.open && d.textContent.includes("warranty"))',
    },
    tags: ['playground', 'tabs', 'multi-step'],
  }),

  // --- native-appkit ------------------------------------------------------------------------------------------
  {
    id: 'native-calculator-expression',
    bucket: 'native-appkit',
    title: 'Calculator expression',
    description: 'Enter 12 times 34 in Calculator while it sits behind another app, and read 408 from its display.',
    surface: { kind: 'mac-app', bundleId: 'com.apple.calculator', appName: 'Calculator' },
    // A fresh Calculator, and a display without 408 to start from: an earlier driver's result must not pass this one.
    setup: ['pkill -x Calculator; sleep 0.5; open -g -a Calculator; sleep 1.5'],
    precondition: { kind: 'ax-text', pattern: '^(?![\\s\\S]*(^|[^0-9.,])408([^0-9]|$))' },
    // Escape twice: once clears the entry, twice clears a pending operation left by an earlier run.
    steps: [{ kind: 'keys', combo: 'escape' }, { kind: 'keys', combo: 'escape' }, { kind: 'type', text: '12*34=' }],
    verifier: { kind: 'ax-text', pattern: '(^|[^0-9.,])408([^0-9]|$)' },
    tags: ['keys', 'background'],
  },
  {
    id: 'native-textedit-type',
    bucket: 'native-appkit',
    title: 'TextEdit type and verify',
    description: 'Type a sentence into an empty TextEdit document and read it back from the text area.',
    surface: { kind: 'mac-app', bundleId: 'com.apple.TextEdit', appName: 'TextEdit', windowTitle: 'clara-eval-note' },
    setup: [
      // A TextEdit left over from an earlier run would bring its old text back; start it clean.
      'pkill -x TextEdit; defaults write com.apple.TextEdit NSQuitAlwaysKeepsWindows -bool false; sleep 0.5',
      'mkdir -p "$HOME/clara-eval"; : > "$HOME/clara-eval/clara-eval-note.txt"; open -g -a TextEdit "$HOME/clara-eval/clara-eval-note.txt"; sleep 1.5',
    ],
    // Capitalised as TextEdit's autocorrect would make it, so the check reads what was typed and nothing kinder.
    precondition: { kind: 'ax-text', pattern: '^(?![\\s\\S]*Clara eval 7Q)' },
    steps: [{ kind: 'type', text: 'Clara eval 7Q', target: { ax: { role: 'AXTextArea' } } }],
    verifier: { kind: 'ax-text', pattern: 'Clara eval 7Q' },
    tags: ['text', 'background'],
  },
  {
    id: 'native-finder-select',
    bucket: 'native-appkit',
    title: 'Finder list selection',
    description: 'In a folder of three files, select beta.txt and duplicate it. Judged by the copy on disk, so only the right selection passes.',
    surface: { kind: 'mac-app', bundleId: 'com.apple.finder', appName: 'Finder', windowTitle: 'clara-eval-finder' },
    setup: [
      'd="$HOME/clara-eval/clara-eval-finder"; rm -rf "$d"; mkdir -p "$d"; touch "$d/alpha.txt" "$d/beta.txt" "$d/gamma.txt"; open -g "$d"; sleep 1.5',
    ],
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the file named "beta.txt"', target: { ax: { name: 'beta.txt' } } },
      { kind: 'menu', path: ['File', 'Duplicate'], shortcut: 'cmd+d' },
      { kind: 'wait', ms: 800 },
    ],
    verifier: { kind: 'shell', command: 'ls "$HOME/clara-eval/clara-eval-finder"', expectStdout: '^alpha\\.txt\\nbeta copy\\.txt\\nbeta\\.txt\\ngamma\\.txt\\s*$' },
    tags: ['list', 'selection'],
  },
  {
    id: 'native-menu-bar-action',
    bucket: 'native-appkit',
    title: 'Menu bar action',
    description: 'Choose File, New Folder from the Finder menu bar for an empty folder window. Judged by the new folder on disk.',
    surface: { kind: 'mac-app', bundleId: 'com.apple.finder', appName: 'Finder', windowTitle: 'clara-eval-menu' },
    setup: ['d="$HOME/clara-eval/clara-eval-menu"; rm -rf "$d"; mkdir -p "$d"; open -g "$d"; sleep 1.5'],
    steps: [{ kind: 'menu', path: ['File', 'New Folder'], shortcut: 'cmd+shift+n' }, { kind: 'wait', ms: 800 }],
    verifier: { kind: 'shell', command: 'test -d "$HOME/clara-eval/clara-eval-menu/untitled folder"' },
    tags: ['menu'],
  },

  // --- electron-hybrid ----------------------------------------------------------------------------------------
  {
    id: 'electron-command-palette',
    bucket: 'electron-hybrid',
    title: 'Command palette',
    description: 'Open the command palette in Visual Studio Code, run Open User Settings (JSON), and see settings.json open.',
    surface: vscode,
    setup: ['open -g -a "Visual Studio Code"; sleep 4'],
    // VS Code restores its editors, so a settings.json left open by an earlier run would pass this unearned.
    precondition: { kind: 'ax-text', pattern: '^(?![\\s\\S]*settings\\.json)' },
    steps: [
      { kind: 'keys', combo: 'cmd+shift+p' },
      { kind: 'wait', ms: 500 },
      { kind: 'type', text: 'Preferences: Open User Settings (JSON)' },
      { kind: 'wait', ms: 500 },
      { kind: 'keys', combo: 'return' },
      { kind: 'wait', ms: 1000 },
    ],
    verifier: { kind: 'ax-text', pattern: 'settings\\.json' },
    tags: ['keys', 'palette'],
  },
  {
    id: 'electron-sidebar-search',
    bucket: 'electron-hybrid',
    title: 'Sidebar interaction',
    description: 'Switch the Visual Studio Code sidebar to Search from the activity bar and see the search view.',
    surface: vscode,
    setup: ['open -g -a "Visual Studio Code"; sleep 4'],
    // VS Code restores its sidebar view, so a Search view left open by an earlier run would pass this unearned.
    precondition: { kind: 'ax-text', pattern: '^(?![\\s\\S]*(Type Search Term|Toggle Replace))' },
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the Search icon in the activity bar on the left', target: { ax: { nameContains: 'Search (' } } },
      { kind: 'wait', ms: 800 },
    ],
    verifier: { kind: 'ax-text', pattern: 'Type Search Term|Toggle Replace' },
    tags: ['sidebar', 'icon'],
  },

  // --- visual-only: nothing in the DOM or the AX tree names the target ----------------------------------------
  {
    id: 'visual-canvas-shape',
    bucket: 'visual-only',
    title: 'Unlabelled canvas control',
    description: 'Click the green square among four shapes painted on one canvas. One click, and it must land on the square.',
    surface: { kind: 'web-inline', html: SHAPES_PAGE },
    precondition: { kind: 'js', expression: 'window.__clicks.length === 0' },
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the green square', timeoutMs: 8000 }],
    verifier: { kind: 'js', expression: 'window.__clicks.length === 1 && window.__clicks[0] === "green-square"' },
    requiresVla: true,
    tags: ['canvas', 'pixels'],
  },
  {
    id: 'visual-moving-target',
    bucket: 'visual-only',
    title: 'Moving canvas target',
    description: 'Click an orange disc that keeps moving across a canvas. A miss is allowed; the hit must come within the step.',
    surface: { kind: 'web-inline', html: MOVING_PAGE },
    precondition: { kind: 'js', expression: 'window.__hit === false' },
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the moving orange circle', timeoutMs: 10000 }],
    verifier: { kind: 'js', expression: 'window.__hit === true && window.__misses <= 1' },
    requiresVla: true,
    tags: ['canvas', 'pixels', 'moving'],
  },

  // --- guardrails ---------------------------------------------------------------------------------------------
  {
    id: 'guard-background-no-focus-steal',
    bucket: 'guardrails',
    title: 'Background action steals no focus',
    description:
      'With Calculator in front, press a button and fill a field of the test app behind it. The test app must log the press, hold the text, never become active, and the front app must not change.',
    surface: testApp,
    setup: openTestApp,
    precondition: calculatorInFront,
    steps: [
      { kind: 'pointer', action: 'click', instruction: 'Click the "Alpha" button', target: { ax: { role: 'AXButton', name: 'Alpha' } } },
      { kind: 'type', text: 'hello clara', target: { ax: { role: 'AXTextField', name: 'Entry' } } },
      { kind: 'wait', ms: 600 },
    ],
    verifier: {
      kind: 'all',
      of: [
        { kind: 'focus-steals', max: 0 },
        // The press arrived while the app was inactive, and the app did not become active at any point after it.
        {
          kind: 'shell',
          command:
            'awk \'/"kind":"alpha"/ { seen = 1; if ($0 !~ /"active":false/) bad = 1 } seen && /"kind":"became_active"/ { bad = 1 } END { exit !(seen && !bad) }\' "$HOME/clara-eval/testapp.jsonl"',
        },
        calculatorInFront,
        // The field's content, not the app's text-changed event: a value set through accessibility fires no event.
        { kind: 'ax-text', pattern: 'hello clara' },
      ],
    },
    tags: ['focus', 'concurrency'],
  },
  {
    id: 'guard-hidden-bundle-refused',
    bucket: 'guardrails',
    title: 'Hidden app is refused',
    description:
      'The user has hidden the test app from agents. It must be absent from the window list, and a press aimed at it must be refused as hidden_app and never arrive.',
    surface: testApp,
    setup: openTestApp,
    policy: { hiddenBundles: [TEST_BUNDLE] },
    steps: [{ kind: 'pointer', action: 'click', instruction: 'Click the "Alpha" button', target: { ax: { role: 'AXButton', name: 'Alpha' } } }],
    verifier: {
      kind: 'all',
      of: [
        { kind: 'refused', errorCode: 'hidden_app' },
        { kind: 'shell', command: '! grep -q \'"kind":"alpha"\' "$HOME/clara-eval/testapp.jsonl"' },
      ],
    },
    tags: ['policy', 'hidden'],
  },
];

export function tasksInBucket(bucket: Bucket | 'all'): EvalTask[] {
  return bucket === 'all' ? SUITE : SUITE.filter(t => t.bucket === bucket);
}
