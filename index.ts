/**
 * 在线编程（online-ide）
 *
 * 支持四种语言：
 *  - Python   ：浏览器端 Skulpt 直接运行；代码里用到 turtle / tkinter /
 *               pygame / Pygame Zero 时自动切到服务器端的图形界面（Xvfb 画面流）
 *  - C++      ：服务器端 g++ 编译执行
 *  - Scratch  ：内嵌 Scratch3 编辑器（scratch.min.js），配套实现 /scratch/* 接口
 *  - ScratchJr：内嵌 ScratchJr 编辑器（app.bundle.js），通过 window.JrConfig 钩子保存/加载
 *
 * 所有语言的作品统一保存在 MongoDB 集合 `ide.project`，自增数字主键 `pid`。
 * 二进制素材（Scratch 上传素材、作品封面）保存在 `ide.asset` 集合。
 */

import { execFile, execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, promises as fs, readFileSync, realpathSync, unlinkSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    Context, ForbiddenError, Handler, PRIV, SettingModel, SystemModel, UserModel, db,
} from 'hydrooj';

// ---------------------------------------------------------------------------
// 路径与集合
// ---------------------------------------------------------------------------

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const SCRATCH_LIB_DIR = path.join(PUBLIC_DIR, 'scratch3', 'library');
const SCRATCH_ASSET_DIR = path.join(SCRATCH_LIB_DIR, 'asset');
const DEFAULT_PROJECT_FILE = path.resolve(__dirname, 'data', 'default_project.json');

const projectColl = () => db.collection('ide.project');
const assetColl = () => db.collection('ide.asset');
const counterColl = () => db.collection('ide.counter');
// 管理员上传的公共素材（Scratch 造型 / 背景 / 声音）的索引，文件本体仍然放 ide.asset
const libraryColl = () => db.collection('ide.library');

const LANGUAGES = ['python', 'cpp', 'scratch', 'scratchjr'] as const;
type Language = typeof LANGUAGES[number];

/**
 * 历史语言标识：早期「Python · GUI 互动」是独立入口（pygui），
 * 现在已经合并进 Python，旧作品仍要能列出来、打开。
 */
const LEGACY_LANGUAGE: Record<string, Language> = { pygui: 'python' };

function normalizeLanguage(lang: string): string {
    return LEGACY_LANGUAGE[lang] || lang;
}

/** 列表 / 展示的过滤条件：Python 要同时带上历史 pygui 作品 */
function languageFilter(lang: string): any {
    if (lang === 'python') return { $in: ['python', 'pygui'] };
    return lang;
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/**
 * 取出底层的 IncomingMessage。传进来的应当是本插件的 `handler.context`（koa ctx），
 * 它由 koa 在 createContext 时挂上 `.req` / `.request.req`。
 * 注意：不要把 Handler 本身传进来 —— Handler 上不少属性是 cordis 的注入项，
 * 访问 `handler.req` 会直接抛 "cannot get property xxx without inject"。
 */
function rawReqOf(src: any): any {
    if (!src) return null;
    try {
        if (src.request?.req && typeof src.request.req.on === 'function') return src.request.req;
    } catch (e) { /* 注入属性取值失败，忽略 */ }
    try {
        if (src.req && typeof src.req.on === 'function') return src.req;
    } catch (e) { /* 同上 */ }
    return null;
}

/** 读取原始请求体（用于 Content-Type 不在 koa-body 解析范围内的二进制请求，例如 Scratch 素材） */
function readRawBody(src: any): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const req = rawReqOf(src);
        if (!req || typeof req.on !== 'function') {
            resolve(Buffer.alloc(0));
            return;
        }
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

/** 生成自增数字主键 */
async function nextPid(): Promise<number> {
    const res: any = await (counterColl() as any).findOneAndUpdate(
        { _id: 'project' },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' },
    );
    const doc = res?.value || res;
    return doc?.seq || 1;
}

function jsonResponse(handler: Handler, payload: any) {
    handler.response.type = 'application/json';
    handler.response.body = JSON.stringify(payload);
}

function binaryResponse(handler: Handler, buf: Buffer, contentType: string) {
    handler.response.template = null as any;
    handler.response.type = contentType;
    handler.response.body = buf;
}

const MIME_BY_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    bmp: 'image/bmp',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    json: 'application/json',
};

function mimeOf(filename: string) {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/** 读取内置素材库 JSON（带内存缓存） */
const libraryCache: Record<string, any[]> = {};
async function builtinLibrary(name: string): Promise<any[]> {
    if (!libraryCache[name]) {
        try {
            const raw = await fs.readFile(path.join(SCRATCH_LIB_DIR, `${name}.json`), 'utf8');
            libraryCache[name] = JSON.parse(raw);
        } catch (e) {
            libraryCache[name] = [];
        }
    }
    return libraryCache[name];
}

/** 管理员上传的素材（每个 kind 一份内存缓存，上传 / 移除后失效） */
const customLibCache: Record<string, any[]> = {};
async function customLibrary(kind: string): Promise<any[]> {
    if (!customLibCache[kind]) {
        const docs = await libraryColl().find({ kind }).sort({ createAt: -1 }).toArray();
        customLibCache[kind] = docs.map((d: any) => d.item);
    }
    return customLibCache[kind];
}

function invalidateCustomLibrary(kind: string) {
    delete customLibCache[kind];
}

/** 素材库 = 管理员上传的（排前面，最新的在前）+ 内置的 */
async function loadLibrary(name: string): Promise<any[]> {
    return (await customLibrary(name)).concat(await builtinLibrary(name));
}

/** 解析 Scratch 素材库的分页 / 搜索 / 分类参数（形如 "tag=0&&f=&&t=0&&l=0&n=32"） */
function parseLibQuery(body: any): { tag: number, filter: string, tagId: string, offset: number, limit: number } {
    return {
        tag: Number(body?.tag ?? 0),
        filter: String(body?.f ?? '').trim(),
        tagId: String(body?.t ?? '0'),
        offset: Number(body?.l ?? 0) || 0,
        limit: Number(body?.n ?? 32) || 32,
    };
}

function pickRandom<T>(arr: T[]): T | undefined {
    if (!arr.length) return undefined;
    return arr[Math.floor(Math.random() * arr.length)];
}

function escapeRegExp(s: string) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 构造 Scratch 素材资源访问地址（assetId.ext） */
function assetName(item: any): string {
    if (item.md5ext) return item.md5ext;
    const fmt = (item.dataFormat || '').toLowerCase();
    if (fmt) return `${item.assetId}.${fmt}`;
    return String(item.assetId || '');
}

/** 服务端可访问的作品 JSON（Scratch 约定格式） */
async function scratchProjectDoc(pid: number, viewerId: number, domainId: string): Promise<any | null> {
    if (!pid) {
        try {
            const raw = JSON.parse(await fs.readFile(DEFAULT_PROJECT_FILE, 'utf8'));
            return {
                id: 0, authorid: 0, state: 0, title: raw.title || 'Scratch新项目', src: raw.src,
            };
        } catch (e) {
            return null;
        }
    }
    const doc = await projectColl().findOne({ pid, language: 'scratch' });
    if (!doc) return null;
    if (doc.owner !== viewerId && !doc.shared) return null;
    return {
        id: doc.pid,
        authorid: doc.owner,
        state: doc.shared ? 1 : 0,
        title: doc.title,
        src: doc.code,
    };
}

// ---------------------------------------------------------------------------
// 语言元信息（入口页卡片 / 单语言页标题 / 作品封面兜底）
// ---------------------------------------------------------------------------

interface LanguageMeta {
    label: string;
    tagline: string;
    cover: string;
    /** 每门语言的识别色：卡片顶部的色条、作品卡徽标、语言标签都用它，一眼区分 */
    color: string;
    kind: 'code' | 'graphic';
}

const LANGUAGE_META: Record<Language, LanguageMeta> = {
    python: {
        label: 'Python',
        tagline: '浏览器内直接运行；代码里用到 turtle / tkinter / pygame 时自动切到图形界面',
        cover: '/covers/python.jpg',
        color: '#3d5afe',
        kind: 'code',
    },
    cpp: {
        label: 'C++',
        tagline: '服务器端 g++ -std=c++17 编译执行，适合算法与竞赛练习',
        cover: '/covers/cpp.jpg',
        color: '#0091ea',
        kind: 'code',
    },
    scratch: {
        label: 'Scratch',
        tagline: '拖拽积木搭建作品，角色、造型、声音素材齐全',
        cover: '/covers/scratch.jpg',
        color: '#ff8f00',
        kind: 'graphic',
    },
    scratchjr: {
        label: 'ScratchJr',
        tagline: '面向低龄学生，拖动积木即可让角色动起来',
        cover: '/covers/scratchjr.jpg',
        color: '#7c4dff',
        kind: 'graphic',
    },
};

function languageList() {
    return LANGUAGES.map((lang) => ({ language: lang, ...LANGUAGE_META[lang] }));
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

/** /ide —— 在线编程入口页：四种语言的入口卡片 + 作品展示 */
class IDEHomeHandler extends Handler {
    async get() {
        this.response.template = 'ide_home.html';
        this.response.body = {
            languages: languageList(),
            defaultProjectFile: DEFAULT_PROJECT_FILE,
        };
    }
}

/** /ide/:language —— 每种语言一个独立页面 */
class IDELanguageHandler extends Handler {
    async get() {
        const language = String(this.args.language || '') as Language;
        // Pygame Zero / 旧的「Python · GUI 互动」都已合并进 Python，旧链接直接跳过去
        if (language === 'pgzero' || (language as string) === 'pygui') {
            this.response.redirect = '/ide/python';
            return;
        }
        if (!(LANGUAGES as readonly string[]).includes(language)) {
            this.response.status = 404;
            this.response.template = 'error.html';
            this.response.body = { error: { message: '不支持的语言' } };
            return;
        }
        // Python 页自带代码编辑器、素材库和图形运行弹窗，单独一个模板
        this.response.template = language === 'python' ? 'ide_python.html' : 'ide_lang.html';
        const group = EXAMPLE_GROUPS.find((g) => g.language === language);
        this.response.body = {
            language,
            meta: LANGUAGE_META[language],
            languages: languageList(),
            examples: group ? group.items : [],
        };
    }
}

class IDEExamplesHandler extends Handler {
    async get() {
        this.response.template = 'ide_examples.html';
        this.response.body = { groups: EXAMPLE_GROUPS };
    }
}

const EXAMPLE_GROUPS = [
    {
        language: 'python',
        label: 'Python',
        items: [
            {
                title: 'Hello World',
                description: '最简单的 Python 程序',
                code: 'print("Hello, World!")',
            },
            {
                title: 'Turtle 绘制六边形',
                description: '使用 turtle 库绘制图形',
                code: `import turtle\n\nt = turtle.Turtle()\nfor i in range(6):\n    t.forward(100)\n    t.right(60)\n\nturtle.done()`,
            },
            {
                title: 'Turtle 彩色螺旋',
                description: '循环与颜色的组合',
                code: `import turtle\n\nt = turtle.Turtle()\nt.speed(0)\ncolors = ["red", "orange", "yellow", "green", "blue", "purple"]\nfor i in range(120):\n    t.pencolor(colors[i % 6])\n    t.forward(i * 2)\n    t.right(59)\n\nturtle.done()`,
            },
            {
                title: '九九乘法表',
                description: '循环嵌套与字符串格式化',
                code: `for i in range(1, 10):\n    row = []\n    for j in range(1, i + 1):\n        row.append("%d*%d=%d" % (j, i, i * j))\n    print(" ".join(row))`,
            },
            {
                title: '递归求阶乘',
                description: '函数与递归',
                code: `def fact(n):\n    if n <= 1:\n        return 1\n    return n * fact(n - 1)\n\nfor i in range(1, 11):\n    print(i, fact(i))`,
            },
            {
                title: 'tkinter · 点击计数',
                description: '按钮点击 +1，弹窗里实时看到画面变化',
                code: `import tkinter as tk\n\nroot = tk.Tk()\nroot.title("点击计数")\nroot.geometry("480x320")\n\ncount = tk.IntVar(value=0)\nlabel = tk.Label(root, text="0", font=("Helvetica", 48), fg="#1565c0")\nlabel.pack(pady=30)\n\ndef add():\n    count.set(count.get() + 1)\n    label.config(text=str(count.get()))\n\nbtn = tk.Button(root, text="点我 +1", font=("Helvetica", 18), bg="#ffb300", command=add)\nbtn.pack(pady=10)\n\nroot.mainloop()`,
            },
            {
                title: 'tkinter · 鼠标画板',
                description: '拖动鼠标在画布上画线',
                code: `import tkinter as tk\n\nroot = tk.Tk()\nroot.title("鼠标画板")\nroot.geometry("640x420")\n\ncanvas = tk.Canvas(root, bg="white", cursor="pencil")\ncanvas.pack(fill="both", expand=True)\n\nlast = {"x": 0, "y": 0}\n\ndef down(e):\n    last["x"], last["y"] = e.x, e.y\n\ndef move(e):\n    canvas.create_line(last["x"], last["y"], e.x, e.y, fill="#e91e63", width=3)\n    last["x"], last["y"] = e.x, e.y\n\ncanvas.bind("<ButtonPress-1>", down)\ncanvas.bind("<B1-Motion>", move)\nroot.mainloop()`,
            },
            {
                title: 'pygame · 弹球动画',
                description: '小球自动弹跳，弹窗里实时显示画面',
                code: `import pygame\nimport sys\n\npygame.init()\nscreen = pygame.display.set_mode((640, 420))\npygame.display.set_caption("弹球动画")\nclock = pygame.time.Clock()\n\nx, y = 80, 60\ndx, dy = 5, 4\nr = 24\n\nwhile True:\n    for event in pygame.event.get():\n        if event.type == pygame.QUIT:\n            pygame.quit()\n            sys.exit()\n    x += dx\n    y += dy\n    if x - r <= 0 or x + r >= 640:\n        dx = -dx\n    if y - r <= 0 or y + r >= 420:\n        dy = -dy\n    screen.fill((18, 24, 38))\n    pygame.draw.circle(screen, (0, 191, 165), (x, y), r)\n    pygame.display.flip()\n    clock.tick(60)`,
            },
            {
                title: 'Pygame Zero · 弹跳小球',
                description: 'WIDTH / HEIGHT + draw、update 的极简写法',
                code: `WIDTH = 640\nHEIGHT = 420\n\nball = Rect((80, 60), (48, 48))\nvx = 6\nvy = 5\n\ndef update():\n    global vx, vy\n    ball.x += vx\n    ball.y += vy\n    if ball.left < 0 or ball.right > WIDTH:\n        vx = -vx\n    if ball.top < 0 or ball.bottom > HEIGHT:\n        vy = -vy\n\ndef draw():\n    screen.fill((18, 24, 38))\n    screen.draw.filled_rect(ball, "orange")\n    screen.draw.text("Pygame Zero", (16, 14), fontsize=30, color="white")`,
            },
        ],
        tips: [
            '页面会自动识别：写 WIDTH / HEIGHT 和 draw、update 就按 Pygame Zero 运行；turtle / tkinter / pygame 主循环写法直接运行。',
            '左侧素材库可以上传图片、声音、字体和其他文件，上传后自动放进程序目录和 images / sounds / fonts / data 子目录。',
            '运行前先用鼠标点一下画面，键盘事件才会送达程序；方向键按住可以持续移动。',
        ],
    },
    {
        language: 'cpp',
        label: 'C++',
        items: [
            {
                title: 'Hello World',
                description: '最简单的 C++ 程序',
                code: `#include <iostream>\nusing namespace std;\n\nint main() {\n    cout << "Hello, World!" << endl;\n    return 0;\n}`,
            },
            {
                title: '斐波那契数列',
                description: '输出前 20 项',
                code: `#include <iostream>\nusing namespace std;\n\nint main() {\n    long long a = 0, b = 1;\n    for (int i = 1; i <= 20; i++) {\n        cout << a << " ";\n        long long c = a + b;\n        a = b;\n        b = c;\n    }\n    cout << endl;\n    return 0;\n}`,
            },
            {
                title: '100 以内的素数',
                description: '函数与循环',
                code: `#include <iostream>\n#include <cmath>\nusing namespace std;\n\nbool isPrime(int n) {\n    if (n <= 1) return false;\n    for (int i = 2; i <= sqrt(n); i++)\n        if (n % i == 0) return false;\n    return true;\n}\n\nint main() {\n    for (int i = 2; i <= 100; i++)\n        if (isPrime(i)) cout << i << " ";\n    cout << endl;\n    return 0;\n}`,
            },
        ],
    },
    {
        language: 'scratch',
        label: 'Scratch',
        items: [],
        tips: [
            '点击左侧积木区拖拽积木搭建脚本，右上角绿旗运行。',
            '保存作品请使用编辑器左上角「文件 → 保存作品」，作品会保存到本站。',
            '「文件 → 从电脑中上传」可以打开本地的 .sb3 作品。',
        ],
    },
    {
        language: 'scratchjr',
        label: 'ScratchJr',
        items: [],
        tips: [
            '适合低龄学生，拖动积木即可让角色移动、说话、跳舞。',
            '完成创作后点击页面顶部「保存到云端」即可保存作品。',
        ],
    },
];

// ---------------------------------------------------------------------------
// C++ 执行：服务器端 g++ 编译 + 运行，支持标准输入（stdin）
// ---------------------------------------------------------------------------

/** 编译超时（毫秒） */
const CPP_COMPILE_TIMEOUT_MS = 20000;
/** 运行超时（毫秒）；同时用 ulimit -t 限制 CPU 时间 */
const CPP_RUN_TIMEOUT_MS = 10000;
/** 单路输出最多回传的字符数，超出截断，避免大输出打爆内存与网络 */
const CPP_MAX_OUTPUT = 256 * 1024;
/** 代码与输入的长度上限 */
const CPP_MAX_CODE_LEN = 100000;
const CPP_MAX_INPUT_LEN = 65536;
/**
 * 资源限制 + 降权：用户代码一律以 nobody 身份执行（先设 ulimit，再用 setpriv 降权）。
 * 这样即使代码里写 system("rm -rf /")、fork 炸弹、读 /root/.hydro/config.json，也伤不到站点本身。
 *  -v 虚拟内存   -t CPU 时间   -f 单文件大小   -u 最多进程数（挡 fork 炸弹）
 * 加 2>/dev/null 是为了 ulimit 本身失败时不要把错误混进程序输出。
 */
const CPP_COMPILE_ULIMIT = [
    'ulimit -v 3145728 2>/dev/null', // 编译放宽到 3GB，g++ 本身吃内存
    'ulimit -t 20 2>/dev/null',
    'ulimit -u 64 2>/dev/null',
];
const CPP_RUN_ULIMIT = [
    'ulimit -v 524288 2>/dev/null', // 运行限 512MB
    'ulimit -t 10 2>/dev/null',
    'ulimit -f 4096 2>/dev/null',
    'ulimit -u 64 2>/dev/null',
];
/** 跑用户代码的非特权账号（nobody:nogroup） */
const CPP_SANDBOX_UID = 65534;
const CPP_SANDBOX_GID = 65534;

/**
 * 把一条命令包成「bash → 设 ulimit → setpriv 降权 → 目标程序」。
 * 参数用 bash -c 的 $@ 传递，不做任何字符串拼接，避免转义问题。
 */
function sandboxCommand(ulimits: string[], program: string, programArgs: string[]): [string, string[]] {
    const script = `${ulimits.join('; ')}; `
        + `exec setpriv --reuid=${CPP_SANDBOX_UID} --regid=${CPP_SANDBOX_GID} --clear-groups -- "$@"`;
    return ['/bin/bash', ['-c', script, 'hydro-ide-sandbox', program, ...programArgs]];
}

/**
 * g++ 的真实路径。
 * 站点里的 g++ 是 /root/.nix-profile/bin/g++，而 /root 对 nobody 不可读，
 * 直接用它降权后会「Permission denied」，所以解析到 /nix/store/... 下的真实路径。
 */
let gppPathCache: string | null = null;
function gppPath(): string {
    if (gppPathCache) return gppPathCache;
    let resolved = 'g++';
    try {
        const found = execFileSync('/bin/bash', ['-lc', 'command -v g++'], { encoding: 'utf8' })
            .trim().split('\n')[0];
        if (found) {
            try { resolved = realpathSync(found); } catch (e) { resolved = found; }
        }
    } catch (e) { /* 找不到就退回 PATH 里的 g++ */ }
    gppPathCache = resolved;
    return resolved;
}

interface ProcResult {
    code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    timeMs: number;
}

interface RunOptions {
    stdin?: string;
    timeoutMs: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}

/**
 * 跑一个子进程，把 stdin 喂进去，超时杀掉整个进程组。
 * 用 spawn + 参数数组而不是 exec 拼接命令，避免任何转义问题。
 */
function runProcess(cmd: string, args: string[], options: RunOptions): Promise<ProcResult> {
    const { stdin = '', timeoutMs, cwd, env } = options;
    return new Promise((resolve) => {
        const startedAt = Date.now();
        // detached 让子进程自成进程组，超时时可以整组一起杀
        const child = spawn(cmd, args, {
            detached: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd,
            env: env ? { ...process.env, ...env } : process.env,
        });
        let stdout = '';
        let stderr = '';
        let truncated = false;
        let timedOut = false;
        let settled = false;

        const push = (which: 'stdout' | 'stderr', chunk: Buffer) => {
            const s = chunk.toString('utf8');
            if (which === 'stdout') {
                if (stdout.length < CPP_MAX_OUTPUT) stdout += s.slice(0, CPP_MAX_OUTPUT - stdout.length);
                else truncated = true;
            } else if (stderr.length < CPP_MAX_OUTPUT) stderr += s.slice(0, CPP_MAX_OUTPUT - stderr.length);
            else truncated = true;
        };

        child.stdout.on('data', (c: Buffer) => push('stdout', c));
        child.stderr.on('data', (c: Buffer) => push('stderr', c));
        // 程序不读输入就退出时写 stdin 会 EPIPE，忽略即可
        child.stdin.on('error', () => { /* ignore */ });

        const timer = setTimeout(() => {
            timedOut = true;
            try { process.kill(-child.pid as number, 'SIGKILL'); } catch (e) {
                try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ }
            }
        }, timeoutMs);

        const finish = (code: number | null, signal: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
                code,
                signal,
                stdout,
                stderr: truncated ? `${stderr}\n[输出过长，已截断]` : stderr,
                timedOut,
                timeMs: Date.now() - startedAt,
            });
        };

        child.on('error', (e) => { stderr += `\n${e.message}`; finish(-1, null); });
        child.on('close', (code, signal) => finish(code, signal));

        try {
            if (stdin) child.stdin.write(stdin);
            child.stdin.end();
        } catch (e) { /* ignore */ }
    });
}

interface CppResult {
    stage: 'compile' | 'run';
    output: string;
    error: string;
    exitCode: number | null;
    signal: string | null;
    timeMs: number;
    timedOut: boolean;
}

/**
 * 编译并运行一段 C++ 代码。
 * 编译与运行分开计时；两步都在 nobody 身份下落 ulimit 执行，超时杀整个进程组。
 */
async function executeCpp(code: string, stdin: string): Promise<CppResult> {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydro-ide-cpp-'));
    const sourcePath = path.join(workDir, 'main.cpp');
    const execPath = path.join(workDir, 'main');
    try {
        await fs.writeFile(sourcePath, code);
        // 降权到 nobody 之后仍然要能在工作目录里读写
        await fs.chmod(workDir, 0o777);
        await fs.chmod(sourcePath, 0o644);

        const [cCmd, cArgs] = sandboxCommand(
            CPP_COMPILE_ULIMIT, gppPath(),
            ['-std=c++17', '-O2', '-pipe', '-o', execPath, sourcePath],
        );
        const compiled = await runProcess(cCmd, cArgs, { stdin: '', timeoutMs: CPP_COMPILE_TIMEOUT_MS, cwd: workDir });

        if (compiled.timedOut) {
            return {
                stage: 'compile', output: '', error: '编译超时（超过 20 秒）',
                exitCode: null, signal: null, timeMs: compiled.timeMs, timedOut: true,
            };
        }
        if (compiled.code !== 0) {
            return {
                stage: 'compile', output: '', error: compiled.stderr || '编译失败',
                exitCode: compiled.code, signal: compiled.signal, timeMs: compiled.timeMs, timedOut: false,
            };
        }

        // 编译通过；编译警告留到结果里一起展示
        const warnings = compiled.stderr;

        await fs.chmod(execPath, 0o755);
        const [rCmd, rArgs] = sandboxCommand(CPP_RUN_ULIMIT, execPath, []);
        const ran = await runProcess(rCmd, rArgs, { stdin, timeoutMs: CPP_RUN_TIMEOUT_MS, cwd: workDir });

        return {
            stage: 'run',
            output: ran.stdout,
            error: (warnings ? `[编译警告]\n${warnings}\n` : '') + ran.stderr,
            exitCode: ran.code,
            signal: ran.signal,
            timeMs: ran.timeMs,
            timedOut: ran.timedOut,
        };
    } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => { /* ignore */ });
    }
}

// ---------------------------------------------------------------------------
// Python · GUI 互动（pygui）
//
// 和「静态截图」不同，这里给每个用户开一个长期会话：
//   Xvfb 虚拟屏  →  用户程序（tkinter / pygame）  →  画面采集器循环截图
// 浏览器按帧率拉取 /ide/pygui/frame/:sid 拿到 JPEG，鼠标键盘事件通过
// /ide/pygui/input 交给 xdotool 转发到虚拟屏，实现真正的实时操作。
//
// 同一个人同一时间只保留一个会话；所有进程都 detach 成独立进程组，
// 停会话时按进程组整组 SIGKILL，避免残留。
// ---------------------------------------------------------------------------

const GUI_SCREEN_W = 900;
const GUI_SCREEN_H = 700;
const GUI_DISPLAY_MIN = 90;
const GUI_DISPLAY_MAX = 150;
const GUI_MAX_SESSIONS = 6;
/** 超过 5 分钟没有任何画面 / 输入请求就回收 */
const GUI_IDLE_TTL = 5 * 60 * 1000;
/** 用户程序自己退出后，画面保留 30 秒供查看最后结果 */
const GUI_KEEP_AFTER_EXIT = 30 * 1000;

/**
 * Pygame Zero 的启动引导：用户写的是 WIDTH/HEIGHT + draw/update 那一套「模块级」代码，
 * 需要由官方的 pgzero.runner 负责建窗口、注入 screen 等内置对象再跑主循环。
 */
const PGZERO_BOOTSTRAP = [
    'import sys',
    "sys.argv = ['pgzrun', 'main_app.py']",
    'from pgzero.runner import main',
    'main()',
    '',
].join('\n');

/** 服务器上有没有装 Pygame Zero（apt 包 python3-pgzero），结果缓存 */
let pgzeroAvailable: boolean | null = null;
function hasPgzero(): boolean {
    if (pgzeroAvailable === null) {
        try {
            execFileSync('/usr/bin/python3', ['-c', 'import pgzero'], { timeout: 5000, stdio: 'ignore' });
            pgzeroAvailable = true;
        } catch (e) {
            pgzeroAvailable = false;
        }
    }
    return pgzeroAvailable;
}

/** 自动判断这段代码该用哪种方式跑：Pygame Zero 写法（WIDTH/HEIGHT + draw）还是常规 tkinter / pygame */
function detectGuiMode(code: string): 'pgzero' | 'plain' {
    if (/^\s*(?:import\s+pgzero|from\s+pgzero)/m.test(code)) return 'pgzero';
    if (/^\s*WIDTH\s*=/m.test(code) && /\bdef\s+draw\s*\(/.test(code)) return 'pgzero';
    return 'plain';
}

/**
 * GUI 互动依赖自检（结果进程内缓存）：Xvfb / scrot / xdotool + tkinter / Pillow / pygame。
 * 一台机器一次装好就一直可用；缺哪项就在点「运行」时直接把安装命令告诉管理员，
 * 省得用户面对一个黑屏不知从哪下手。安装脚本在 assets/install-gui-deps.sh。
 */
let guiMissingDeps: string[] | null = null;
function missingGuiDeps(): string[] {
    if (guiMissingDeps === null) {
        const missing: string[] = [];
        for (const [bin, label] of [['/usr/bin/Xvfb', 'Xvfb'], ['/usr/bin/scrot', 'scrot'], ['/usr/bin/xdotool', 'xdotool']]) {
            if (!existsSync(bin)) missing.push(label);
        }
        try {
            execFileSync('/usr/bin/python3', ['-c', 'import tkinter, PIL, pygame'], { timeout: 10000, stdio: 'ignore' });
        } catch (e) {
            missing.push('python3-tk / python3-pil / python3-pygame');
        }
        guiMissingDeps = missing;
    }
    return guiMissingDeps;
}

interface GuiSession {
    sid: string;
    uid: number;
    dir: string;
    display: number;
    xvfb: any;
    wm: any;
    app: any;
    stream: any;
    createdAt: number;
    lastActive: number;
    exitAt: number | null;
    log: string;
    moveBusy: boolean;
    closed: boolean;
}

const guiSessions = new Map<string, GuiSession>();
const guiDisplayInUse = new Set<number>();
let guiSweeperStarted = false;
let guiStaleCleaned = false;

// ---------------------------------------------------------------------------
// 图形会话素材库：每个用户一个目录，支持子文件夹，持久保存在插件 data 目录下
// ---------------------------------------------------------------------------

const GUI_ASSET_ROOT = path.resolve(__dirname, 'data', 'gui-assets');
/** 公共素材库（管理员维护，用户可在编辑器里直接添加到自己素材目录） */
const GUI_LIB_ROOT = path.resolve(__dirname, 'data', 'gui-library');
const GUI_ASSET_MAX_BYTES = 3 * 1024 * 1024;
const GUI_ASSET_MAX_COUNT = 60;
const GUI_ASSET_MAX_DEPTH = 4;
/** 素材根目录默认就有的四个文件夹，和程序里的目录保持一致 */
const GUI_ASSET_DEFAULT_DIRS = ['images', 'sounds', 'fonts', 'files'];

type GuiAssetKind = 'image' | 'sound' | 'font' | 'data';

const GUI_ASSET_EXT: Record<GuiAssetKind, string[]> = {
    image: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'],
    sound: ['wav', 'mp3', 'ogg', 'flac'],
    font: ['ttf', 'otf'],
    data: ['txt', 'csv', 'json', 'dat'],
};

const GUI_ASSET_KINDS: GuiAssetKind[] = ['image', 'sound', 'font', 'data'];

const GUI_ASSET_KIND_LABEL: Record<GuiAssetKind, string> = {
    image: '图片',
    sound: '声音',
    font: '字体',
    data: '文件',
};

/** 后台管理权限：以 Hydro 的 PRIV_EDIT_SYSTEM 为准（超管 priv=-1 也视为有权限） */
function isAdminUser(user: any): boolean {
    if (!user || !user._id) return false;
    try {
        if (typeof user.hasPriv === 'function') return !!user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    } catch (e) { /* 注入属性取值失败，走下面的位判断 */ }
    const priv = Number(user.priv ?? 0);
    if (priv === -1) return true;
    return priv > 0 && (priv & PRIV.PRIV_EDIT_SYSTEM) === PRIV.PRIV_EDIT_SYSTEM;
}

/** 后台接口统一权限检查：没权限时直接返回 403 JSON */
function requireAdmin(handler: Handler): boolean {
    if (isAdminUser(handler.user)) return true;
    handler.response.status = 403;
    jsonResponse(handler, { ok: false, error: '没有后台管理权限' });
    return false;
}

function guiAssetKind(name: string): GuiAssetKind | null {
    const ext = (name.split('.').pop() || '').toLowerCase();
    for (const kind of Object.keys(GUI_ASSET_EXT) as GuiAssetKind[]) {
        if (GUI_ASSET_EXT[kind].includes(ext)) return kind;
    }
    return null;
}

/** 单级目录 / 文件名：安全字符、不以点开头、长度有限 */
function safeGuiAssetSegment(raw: string): boolean {
    if (!raw || raw === '.' || raw === '..') return false;
    if (raw.startsWith('.')) return false;
    if (raw.length > 80) return false;
    return /^[A-Za-z0-9_\-. \u4e00-\u9fa5]+$/.test(raw);
}

/** 相对目录：允许 a/b 这种多级路径，逐级校验，禁止穿越 */
function safeGuiAssetDir(raw: string): string | null {
    const parts = String(raw || '').replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length > GUI_ASSET_MAX_DEPTH) return null;
    for (const p of parts) {
        if (!safeGuiAssetSegment(p)) return null;
    }
    return parts.join('/');
}

/** 素材名只允许安全字符 + 白名单扩展名，避免路径穿越和上传可执行文件 */
function safeGuiAssetName(raw: string): string | null {
    const name = path.basename(String(raw || '')).trim();
    if (!safeGuiAssetSegment(name)) return null;
    return guiAssetKind(name) ? name : null;
}

function guiAssetDirOf(uid: number): string {
    return path.join(GUI_ASSET_ROOT, String(uid));
}

/** 确保用户素材根目录存在，并带默认的四个文件夹 */
async function ensureGuiAssetRoot(uid: number): Promise<string> {
    const root = guiAssetDirOf(uid);
    await fs.mkdir(root, { recursive: true, mode: 0o755 });
    for (const d of GUI_ASSET_DEFAULT_DIRS) {
        await fs.mkdir(path.join(root, d), { recursive: true, mode: 0o755 }).catch(() => { /* ignore */ });
    }
    return root;
}

/** 相对路径 -> 磁盘绝对路径；不合法返回 null */
function guiAssetPath(uid: number, rel: string): string | null {
    const safe = safeGuiAssetDir(rel);
    if (safe === null) return null;
    const root = guiAssetDirOf(uid);
    const abs = path.resolve(root, safe);
    if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null;
    return abs;
}

/** 递归收集素材文件（相对路径） */
async function walkGuiAssetFiles(root: string, dir = '', depth = 0): Promise<string[]> {
    let entries: any[] = [];
    try {
        entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
    } catch (e) {
        return [];
    }
    const out: string[] = [];
    for (const ent of entries) {
        const rel = dir ? `${dir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            if (depth + 1 <= GUI_ASSET_MAX_DEPTH) out.push(...await walkGuiAssetFiles(root, rel, depth + 1));
        } else if (ent.isFile()) {
            out.push(rel);
        }
    }
    return out;
}

/** 所有素材（扁平，带相对路径），供文件列表和同步使用 */
async function listGuiAssets(uid: number): Promise<any[]> {
    const root = await ensureGuiAssetRoot(uid);
    const rels = await walkGuiAssetFiles(root);
    const out: any[] = [];
    for (const rel of rels) {
        const name = rel.split('/').pop() || '';
        if (!safeGuiAssetName(name)) continue;
        try {
            const st = await fs.stat(path.join(root, rel));
            out.push({ name, path: rel, size: st.size, kind: guiAssetKind(name) });
        } catch (e) { /* 读不到就跳过 */ }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
}

/** 列出某个目录（默认根目录）：文件夹 + 文件 + 面包屑 */
async function listGuiDir(uid: number, dir: string) {
    const root = await ensureGuiAssetRoot(uid);
    const rel = safeGuiAssetDir(dir);
    if (rel === null) return null;
    const abs = path.join(root, rel);
    let entries: any[] = [];
    try {
        entries = await fs.readdir(abs, { withFileTypes: true });
    } catch (e) {
        return null;
    }
    const folders: any[] = [];
    const files: any[] = [];
    for (const ent of entries) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
            folders.push({ name: ent.name, path: childRel });
        } else if (ent.isFile()) {
            const name = ent.name;
            if (!safeGuiAssetName(name)) continue;
            try {
                const st = await fs.stat(path.join(abs, name));
                files.push({
                    name,
                    path: childRel,
                    size: st.size,
                    kind: guiAssetKind(name),
                    ext: (name.split('.').pop() || '').toLowerCase(),
                });
            } catch (e) { /* ignore */ }
        }
    }
    folders.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    const breadcrumbs = [{ name: '素材库', path: '' }];
    if (rel) {
        let acc = '';
        for (const part of rel.split('/')) {
            acc = acc ? `${acc}/${part}` : part;
            breadcrumbs.push({ name: part, path: acc });
        }
    }
    return { dir: rel, breadcrumbs, folders, files };
}

/**
 * 把用户素材同步进会话目录：根目录放一份（方便按裸文件名读取），
 * 同时保留 images/ sounds/ fonts/ files/ 以及用户自建的子目录结构。
 */
async function syncGuiAssets(uid: number, dir: string, rels?: string[]) {
    const root = await ensureGuiAssetRoot(uid);
    const paths = rels || await walkGuiAssetFiles(root);
    for (const rel of paths) {
        const name = rel.split('/').pop() || '';
        if (!safeGuiAssetName(name)) continue;
        const src = path.join(root, rel);
        const targets = [path.join(dir, name), path.join(dir, rel)];
        for (const dst of targets) {
            try {
                await fs.mkdir(path.dirname(dst), { recursive: true });
                await fs.copyFile(src, dst);
                await fs.chmod(dst, 0o644);
            } catch (e) { /* 素材刚被删掉，忽略 */ }
        }
    }
}

/** 删除会话目录里的素材副本（根目录同名副本 + 对应相对路径） */
async function removeGuiAssetCopies(dir: string, rel: string) {
    const name = rel.split('/').pop() || '';
    await fs.rm(path.join(dir, rel), { recursive: true, force: true }).catch(() => { /* ignore */ });
    if (name) {
        await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => { /* ignore */ });
    }
}

/** 进程重启后，把上一次进程留下的虚拟屏 / 用户程序清掉（会话目录里有 pids.json） */
async function cleanupStaleGuiSessions() {
    let names: string[] = [];
    try { names = await fs.readdir('/tmp'); } catch (e) { return; }
    for (const name of names) {
        if (!name.startsWith('hydro-ide-pygui-')) continue;
        const dir = path.join('/tmp', name);
        try {
            const pids = JSON.parse(await fs.readFile(path.join(dir, 'pids.json'), 'utf8'));
            for (const pid of [pids.stream, pids.app, pids.wm, pids.xvfb]) {
                if (!pid) continue;
                try { process.kill(-Number(pid), 'SIGKILL'); } catch (e) { /* ignore */ }
                try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* ignore */ }
            }
        } catch (e) { /* 没有 pids.json 也照样删目录 */ }
        await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* ignore */ });
    }
}

function appendGuiLog(s: GuiSession, text: string) {
    if (!text) return;
    s.log = (s.log + text).slice(-12000);
}

function killProcessGroup(child: any) {
    if (!child || !child.pid) return;
    try {
        process.kill(-child.pid, 'SIGKILL');
    } catch (e) {
        try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ }
    }
}

async function stopGuiSession(sid: string) {
    const s = guiSessions.get(sid);
    if (!s || s.closed) return;
    s.closed = true;
    guiSessions.delete(sid);
    guiDisplayInUse.delete(s.display);
    killProcessGroup(s.stream);
    killProcessGroup(s.app);
    killProcessGroup(s.wm);
    killProcessGroup(s.xvfb);
    await fs.rm(s.dir, { recursive: true, force: true }).catch(() => { /* ignore */ });
}

function guiSessionOfUid(uid: number): GuiSession | null {
    for (const s of guiSessions.values()) {
        if (s.uid === uid) return s;
    }
    return null;
}

/** 确保 X 的 socket 目录权限正确（必须是 1777，否则 Xvfb 直接拒绝启动）
 *  WSLg 会把 /tmp/.X11-unix 挂成只读 tmpfs，这时用一个可写目录 bind 覆盖它。 */
async function ensureX11Dir() {
    const target = '/tmp/.X11-unix';
    try {
        await fs.mkdir(target, { recursive: true, mode: 0o1777 });
    } catch (e) { /* ignore */ }
    try {
        await fs.chmod(target, 0o1777);
        return;
    } catch (e: any) {
        if (e?.code !== 'EROFS') return;
    }
    const source = '/tmp/hydro-x11-unix';
    try {
        await fs.mkdir(source, { recursive: true, mode: 0o1777 });
        await fs.chmod(source, 0o1777);
    } catch (e) { /* ignore */ }
    try {
        execFileSync('/bin/mount', ['--bind', source, target]);
    } catch (e) {
        // 已经 bind 过会失败，忽略即可
    }
}

function pickGuiDisplay(): number {
    for (let n = GUI_DISPLAY_MIN; n <= GUI_DISPLAY_MAX; n++) {
        if (guiDisplayInUse.has(n)) continue;
        const socket = `/tmp/.X11-unix/X${n}`;
        const lock = `/tmp/.X${n}-lock`;
        if (existsSync(lock)) {
            // 锁文件残留但进程已经死了：清掉后可以复用这个编号
            let pid = 0;
            try { pid = Number(readFileSync(lock, 'utf8').trim()) || 0; } catch (e) { pid = 0; }
            if (pid && existsSync(`/proc/${pid}`)) continue;
            try { unlinkSync(lock); } catch (e) { continue; }
        }
        if (existsSync(socket)) continue;
        guiDisplayInUse.add(n);
        return n;
    }
    throw new Error('服务器上正在运行的图形会话太多了，请稍后再试。');
}

/** 轮询等待 Xvfb 的 socket 出现 */
async function waitForDisplay(display: number, child: any, timeoutMs = 3500): Promise<boolean> {
    const socket = `/tmp/.X11-unix/X${display}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(socket)) return true;
        if (child && child.exitCode !== null) return false;
        await new Promise((r) => setTimeout(r, 60));
    }
    return existsSync(socket);
}

/** 跑一条 xdotool 命令，失败不抛错（输入事件本来就是尽力而为） */
function runXdotool(s: GuiSession, args: string[], timeoutMs = 1500): Promise<{ ok: boolean; stdout: string }> {
    return new Promise((resolve) => {
        execFile('/usr/bin/xdotool', args, {
            timeout: timeoutMs,
            env: { ...process.env, DISPLAY: `:${s.display}` },
        }, (error, stdout) => {
            resolve({ ok: !error, stdout: String(stdout || '') });
        });
    });
}

/** 浏览器 event.key → xdotool 键名 */
const X_SPECIAL_KEYS: Record<string, string> = {
    Enter: 'Return',
    ' ': 'space',
    Backspace: 'BackSpace',
    Tab: 'Tab',
    Escape: 'Escape',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'Prior',
    PageDown: 'Next',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
};

function xdotoolKeyName(key: string, mods: Record<string, boolean>): string | null {
    let name = X_SPECIAL_KEYS[key];
    if (!name) {
        if (key.length !== 1) return null;
        name = key === ' ' ? 'space' : key;
    }
    const parts: string[] = [];
    if (mods.ctrl || mods.meta) parts.push('ctrl');
    if (mods.alt) parts.push('alt');
    if (mods.shift) parts.push('shift');
    return parts.length ? `${parts.join('+')}+${name}` : name;
}

/** 按住 / 松开只支持单个键（xdotool 的 keydown/keyup 不接受组合键），
 *  游戏里靠它把「一直按住方向键」变成持续的按下状态，而不是一串离散按键。 */
function xdotoolSingleKeyName(key: string): string | null {
    const mapped = X_SPECIAL_KEYS[key];
    if (mapped) return mapped;
    if (key.length === 1) return key === ' ' ? 'space' : key;
    return null;
}

interface GuiStartResult {
    sid: string;
    display: number;
    width: number;
    height: number;
}

async function startGuiSession(uid: number, code: string, mode: string = 'plain'): Promise<GuiStartResult> {
    if (guiSessions.size >= GUI_MAX_SESSIONS) {
        throw new Error('当前使用图形互动的人比较多，请稍后再试。');
    }
    const old = guiSessionOfUid(uid);
    if (old) await stopGuiSession(old.sid);

    await ensureX11Dir();
    const display = pickGuiDisplay();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydro-ide-pygui-'));
    const sid = createHash('sha1')
        .update(`${uid}:${Date.now()}:${Math.random()}`)
        .digest('hex').slice(0, 16);

    try {
        await fs.chmod(dir, 0o777);
        const appPath = path.join(dir, 'app.py');
        if (mode === 'pgzero') {
            // 用户代码单独放一个模块，app.py 只负责用 pgzero.runner 把它跑起来
            const userPath = path.join(dir, 'main_app.py');
            await fs.writeFile(userPath, code);
            await fs.chmod(userPath, 0o644);
            await fs.writeFile(appPath, PGZERO_BOOTSTRAP);
        } else {
            await fs.writeFile(appPath, code);
        }
        await fs.chmod(appPath, 0o644);

        // 用户上传的素材一并放进会话目录，程序里可以直接按文件名读写
        await syncGuiAssets(uid, dir);

        const xvfb = spawn('/usr/bin/Xvfb', [
            `:${display}`, '-screen', '0', `${GUI_SCREEN_W}x${GUI_SCREEN_H}x24`, '-ac', '-nolisten', 'tcp',
        ], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });

        const ready = await waitForDisplay(display, xvfb);
        if (!ready) {
            killProcessGroup(xvfb);
            throw new Error('图形环境启动失败，请稍后重试。');
        }

        // 起一个轻量窗口管理器：没有它，tkinter / pygame 窗口没有标题栏，
        // 窗口也不能拖动和关闭。没装 openbox 时降级为无标题栏照常运行。
        let wm: any = null;
        if (existsSync('/usr/bin/openbox')) {
            wm = spawn('/usr/bin/openbox', ['--sm-disable'], {
                detached: true,
                env: {
                    ...process.env,
                    DISPLAY: `:${display}`,
                    HOME: dir,
                    XDG_RUNTIME_DIR: dir,
                    XDG_CONFIG_HOME: path.join(dir, '.config'),
                },
                stdio: ['ignore', 'ignore', 'ignore'],
            });
            wm.on('error', () => { wm = null; });
            // 给 WM 一点时间接管屏幕，否则第一个窗口可能拿不到装饰
            await new Promise((r) => setTimeout(r, 350));
        }

        // 用户程序降权到 nobody 运行，避免 root 执行任意代码
        const app = spawn('/bin/bash', ['-c',
            // 2GB 虚拟内存：pygame 经 Mesa 软件渲染时 1GB 会 std::bad_alloc
            'ulimit -v 2097152 2>/dev/null; ulimit -t 600 2>/dev/null; ulimit -u 128 2>/dev/null; '
            + 'exec setpriv --reuid=65534 --regid=65534 --clear-groups -- /usr/bin/python3 app.py',
        ], {
            detached: true,
            cwd: dir,
            env: {
                ...process.env,
                DISPLAY: `:${display}`,
                HOME: dir,
                XDG_RUNTIME_DIR: dir,
                SDL_AUDIODRIVER: 'dummy',
                MESA_SHADER_CACHE_DISABLE: 'true',
                PYTHONUNBUFFERED: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const session: GuiSession = {
            sid, uid, dir, display, xvfb, wm, app,
            stream: null,
            createdAt: Date.now(),
            lastActive: Date.now(),
            exitAt: null,
            log: '',
            moveBusy: false,
            closed: false,
        };
        app.stdout?.on('data', (c: Buffer) => appendGuiLog(session, `[stdout] ${c.toString('utf8')}`));
        app.stderr?.on('data', (c: Buffer) => appendGuiLog(session, `[stderr] ${c.toString('utf8')}`));
        app.on('close', () => { session.exitAt = Date.now(); });
        app.on('error', (e: Error) => appendGuiLog(session, `[启动失败] ${e.message}\n`));
        xvfb.on('close', () => { if (!session.closed) appendGuiLog(session, '[Xvfb 已退出]\n'); });

        const stream = spawn('/usr/bin/python3', [
            path.resolve(__dirname, 'assets', 'gui_stream.py'),
            path.join(dir, 'frame.jpg'),
            path.join(dir, 'meta.json'),
            // Pillow 的 ImageGrab 抓一帧约 5ms，50ms 的节拍足够跑满 20 帧/秒
            '0.05',
        ], {
            detached: true,
            env: { ...process.env, DISPLAY: `:${display}` },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        session.stream = stream;

        // 记录 pid，进程重启后靠它清理残留
        await fs.writeFile(path.join(dir, 'pids.json'), JSON.stringify({
            xvfb: xvfb.pid, wm: wm ? wm.pid : 0, app: app.pid, stream: stream.pid,
        })).catch(() => { /* ignore */ });

        guiSessions.set(sid, session);
        return { sid, display, width: GUI_SCREEN_W, height: GUI_SCREEN_H };
    } catch (e) {
        guiDisplayInUse.delete(display);
        await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* ignore */ });
        throw e;
    }
}

function guiSweep() {
    const now = Date.now();
    for (const s of guiSessions.values()) {
        const exitedLongAgo = s.exitAt && now - s.exitAt > GUI_KEEP_AFTER_EXIT;
        if (now - s.lastActive > GUI_IDLE_TTL || exitedLongAgo) {
            stopGuiSession(s.sid).catch(() => { /* ignore */ });
        }
    }
}

// ---------------------------------------------------------------------------
// 素材管理接口：列表 / 上传 / 删除 / 读取
// ---------------------------------------------------------------------------

class IDEPyguiAssetsHandler extends Handler {
    async get() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录再使用素材库', folders: [], files: [] });
            return;
        }
        const listing = await listGuiDir(uid, String(this.request.query?.dir || ''));
        if (!listing) {
            jsonResponse(this, { ok: false, error: '目录不存在' });
            return;
        }
        jsonResponse(this, {
            ok: true,
            ...listing,
            assets: await listGuiAssets(uid),
            limit: GUI_ASSET_MAX_COUNT,
            maxSize: GUI_ASSET_MAX_BYTES,
        });
    }

    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录后再上传素材' });
            return;
        }
        const name = safeGuiAssetName(String(this.request.query?.name || ''));
        const dir = safeGuiAssetDir(String(this.request.query?.dir || ''));
        if (!name) {
            jsonResponse(this, {
                ok: false,
                error: '不支持的文件类型。可以传图片（png/jpg/jpeg/gif/bmp/webp/svg）、声音（wav/mp3/ogg/flac）、字体（ttf/otf）或 txt/csv/json。',
            });
            return;
        }
        if (dir === null) {
            jsonResponse(this, { ok: false, error: '目标文件夹不正确' });
            return;
        }
        const buf = await readRawBody(this.context);
        if (!buf.length) {
            jsonResponse(this, { ok: false, error: '文件内容是空的' });
            return;
        }
        if (buf.length > GUI_ASSET_MAX_BYTES) {
            jsonResponse(this, { ok: false, error: `单个素材不能超过 ${GUI_ASSET_MAX_BYTES / 1024 / 1024} MB` });
            return;
        }
        const rel = dir ? `${dir}/${name}` : name;
        const before = await listGuiAssets(uid);
        if (!before.some((a) => a.path === rel) && before.length >= GUI_ASSET_MAX_COUNT) {
            jsonResponse(this, { ok: false, error: `素材最多 ${GUI_ASSET_MAX_COUNT} 个，先删掉一些再传` });
            return;
        }
        const dst = guiAssetPath(uid, rel);
        if (!dst) {
            jsonResponse(this, { ok: false, error: '素材路径不正确' });
            return;
        }
        await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o755 });
        await fs.writeFile(dst, buf);
        await fs.chmod(dst, 0o644).catch(() => { /* ignore */ });

        // 正在运行的会话也立刻拿到这份素材，不用重跑程序
        const session = guiSessionOfUid(uid);
        if (session) await syncGuiAssets(uid, session.dir, [rel]);

        const listing = await listGuiDir(uid, dir);
        jsonResponse(this, {
            ok: true, name, path: rel, dir,
            ...(listing || { folders: [], files: [] }),
            assets: await listGuiAssets(uid),
        });
    }
}

/** POST /ide/pygui/assets/mkdir —— 在素材库里新建文件夹 */
class IDEPyguiAssetMkdirHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const body = this.request.body || {};
        const dir = safeGuiAssetDir(String(body.dir || ''));
        const name = String(body.name || '').trim();
        if (dir === null || !safeGuiAssetSegment(name) || name.length > 40) {
            jsonResponse(this, { ok: false, error: '文件夹名不对，别用 / 和 ..，也不要太长' });
            return;
        }
        const rel = dir ? `${dir}/${name}` : name;
        const target = guiAssetPath(uid, rel);
        if (!target) {
            jsonResponse(this, { ok: false, error: '文件夹路径不正确' });
            return;
        }
        if (existsSync(target)) {
            jsonResponse(this, { ok: false, error: `已经有一个叫「${name}」的文件或文件夹了` });
            return;
        }
        await fs.mkdir(target, { recursive: true, mode: 0o755 });
        const listing = await listGuiDir(uid, dir);
        jsonResponse(this, {
            ok: true, path: rel, dir,
            ...(listing || { folders: [], files: [] }),
            assets: await listGuiAssets(uid),
        });
    }
}

class IDEPyguiAssetDeleteHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const body = this.request.body || {};
        const rel = safeGuiAssetDir(String(body.path || body.name || ''));
        if (!rel) {
            jsonResponse(this, { ok: false, error: '要删除的文件或文件夹路径不正确' });
            return;
        }
        const target = guiAssetPath(uid, rel);
        if (target) await fs.rm(target, { recursive: true, force: true }).catch(() => { /* ignore */ });
        const session = guiSessionOfUid(uid);
        if (session) await removeGuiAssetCopies(session.dir, rel);
        const parent = rel.split('/').slice(0, -1).join('/');
        const listing = await listGuiDir(uid, parent);
        jsonResponse(this, {
            ok: true, dir: parent,
            ...(listing || { folders: [], files: [] }),
            assets: await listGuiAssets(uid),
        });
    }
}

class IDEPyguiAssetFileHandler extends Handler {
    async get() {
        const uid = this.user?._id || 0;
        const rel = safeGuiAssetDir(String(this.request.query?.path || this.args.name || ''));
        if (!uid || !rel) {
            this.response.status = 404;
            binaryResponse(this, Buffer.alloc(0), 'text/plain');
            return;
        }
        try {
            const target = guiAssetPath(uid, rel);
            if (!target) throw new Error('bad path');
            const buf = await fs.readFile(target);
            this.response.addHeader('Cache-Control', 'private, max-age=120');
            binaryResponse(this, buf, mimeOf(rel));
        } catch (e) {
            this.response.status = 404;
            binaryResponse(this, Buffer.alloc(0), 'text/plain');
        }
    }
}

// ---------------------------------------------------------------------------
// 公共素材库：管理员上传，用户可以直接添加到自己的素材目录
// ---------------------------------------------------------------------------

const guiLibColl = () => db.collection('ide.guiasset');

class IDEPyguiLibraryHandler extends Handler {
    async get() {
        if (!this.user?._id) {
            jsonResponse(this, { ok: false, error: '请先登录', items: [] });
            return;
        }
        const docs = await guiLibColl().find({}).sort({ createAt: -1 }).limit(500).toArray();
        jsonResponse(this, {
            ok: true,
            items: docs.map((d: any) => ({
                id: d._id,
                name: d.name,
                kind: d.kind,
                kindLabel: GUI_ASSET_KIND_LABEL[d.kind as GuiAssetKind] || d.kind,
                ext: d.ext,
                size: d.size || 0,
            })),
        });
    }
}

/** POST /ide/pygui/library/add —— 把公共素材复制到当前用户素材目录 */
class IDEPyguiLibraryAddHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const body = this.request.body || {};
        const id = String(body.id || '');
        const dir = safeGuiAssetDir(String(body.dir || ''));
        if (!id || dir === null) {
            jsonResponse(this, { ok: false, error: '参数不正确' });
            return;
        }
        const doc: any = await guiLibColl().findOne({ _id: id });
        if (!doc || !doc.file) {
            jsonResponse(this, { ok: false, error: '公共素材不存在' });
            return;
        }
        await ensureGuiAssetRoot(uid);
        const src = path.join(GUI_LIB_ROOT, doc.file);
        if (!existsSync(src)) {
            jsonResponse(this, { ok: false, error: '公共素材文件丢失了，请联系管理员' });
            return;
        }
        let name = safeGuiAssetName(String(doc.name || '')) || `lib-${id}.${doc.ext}`;
        let rel = dir ? `${dir}/${name}` : name;
        let dst = guiAssetPath(uid, rel);
        if (!dst) {
            jsonResponse(this, { ok: false, error: '目标文件夹不正确' });
            return;
        }
        let n = 1;
        while (dst && existsSync(dst)) {
            const base = name.replace(/\.[^.]+$/, '');
            const ext = doc.ext || name.split('.').pop();
            name = `${base}-${n}.${ext}`;
            rel = dir ? `${dir}/${name}` : name;
            dst = guiAssetPath(uid, rel);
            n += 1;
            if (n > 50) break;
        }
        if (!dst) {
            jsonResponse(this, { ok: false, error: '素材名冲突太多，换个文件夹试试' });
            return;
        }
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.copyFile(src, dst);
        await fs.chmod(dst, 0o644).catch(() => { /* ignore */ });

        const session = guiSessionOfUid(uid);
        if (session) await syncGuiAssets(uid, session.dir, [rel]);

        const listing = await listGuiDir(uid, dir);
        jsonResponse(this, {
            ok: true, name, path: rel, dir,
            ...(listing || { folders: [], files: [] }),
            assets: await listGuiAssets(uid),
        });
    }
}

/** GET /ide/admin/gui-assets —— 公共 GUI 素材列表 */
class IDEAdminGuiAssetsHandler extends Handler {
    async get() {
        if (!requireAdmin(this)) return;
        const docs = await guiLibColl().find({}).sort({ createAt: -1 }).limit(500).toArray();
        jsonResponse(this, {
            ok: true,
            items: docs.map((d: any) => ({
                id: d._id, name: d.name, kind: d.kind,
                kindLabel: GUI_ASSET_KIND_LABEL[d.kind as GuiAssetKind] || d.kind,
                ext: d.ext, size: d.size || 0, createAt: d.createAt,
            })),
        });
    }
}

/** POST /ide/admin/gui-asset/upload?name=&filename= —— 上传公共素材（原始二进制） */
class IDEAdminGuiAssetUploadHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const query = this.request.query || {};
        const name = safeGuiAssetName(String(query.name || query.filename || ''));
        if (!name) {
            jsonResponse(this, {
                ok: false,
                error: '不支持的文件类型，只能传图片、声音、字体或 txt/csv/json/dat',
            });
            return;
        }
        const buf = await readRawBody(this.context);
        if (!buf.length) {
            jsonResponse(this, { ok: false, error: '没有收到文件内容' });
            return;
        }
        if (buf.length > GUI_ASSET_MAX_BYTES) {
            jsonResponse(this, { ok: false, error: `单个素材不能超过 ${GUI_ASSET_MAX_BYTES / 1024 / 1024} MB` });
            return;
        }
        const ext = (name.split('.').pop() || '').toLowerCase();
        const kind = guiAssetKind(name)!;
        const id = `g${createHash('sha1').update(buf).digest('hex').slice(0, 16)}`;
        const file = `${id}.${ext}`;
        await fs.mkdir(GUI_LIB_ROOT, { recursive: true, mode: 0o755 });
        await fs.writeFile(path.join(GUI_LIB_ROOT, file), buf);
        await fs.chmod(path.join(GUI_LIB_ROOT, file), 0o644).catch(() => { /* ignore */ });
        await (guiLibColl() as any).updateOne(
            { _id: id },
            { $set: { name, kind, ext, size: buf.length, file, owner: this.user._id, createAt: new Date() } },
            { upsert: true },
        );
        jsonResponse(this, { ok: true, id, name, kind });
    }
}

/** POST /ide/admin/gui-asset/delete —— 从公共素材库移除 */
class IDEAdminGuiAssetDeleteHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const body = this.request.body || {};
        const id = String(body.id || '');
        if (!id) {
            jsonResponse(this, { ok: false, error: '参数不正确' });
            return;
        }
        const doc: any = await guiLibColl().findOne({ _id: id });
        if (doc && doc.file) {
            await fs.rm(path.join(GUI_LIB_ROOT, doc.file), { force: true }).catch(() => { /* ignore */ });
        }
        await guiLibColl().deleteOne({ _id: id } as any);
        jsonResponse(this, { ok: true });
    }
}

class IDEPyguiStartHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录后再运行图形程序' });
            return;
        }
        const body = this.request.body || {};
        const code = String(body.code ?? '');
        // 页面只保留一个「Python · GUI」，运行方式按代码风格自动识别
        const mode = detectGuiMode(code);
        if (!code.trim()) {
            jsonResponse(this, { ok: false, error: '代码为空，先写点东西再运行' });
            return;
        }
        if (code.length > CPP_MAX_CODE_LEN) {
            jsonResponse(this, { ok: false, error: `代码过长（上限 ${CPP_MAX_CODE_LEN} 字符）` });
            return;
        }
        if (mode === 'pgzero' && !hasPgzero()) {
            jsonResponse(this, { ok: false, error: '服务器上还没安装 Pygame Zero（python3-pgzero），暂时跑不了。' });
            return;
        }
        const missingDeps = missingGuiDeps();
        if (missingDeps.length) {
            jsonResponse(this, {
                ok: false,
                error: `服务器缺少 GUI 运行依赖：${missingDeps.join('、')}。管理员在服务器执行一次即可：`
                    + `bash ${path.join(__dirname, 'assets', 'install-gui-deps.sh')}`,
            });
            return;
        }
        try {
            const result = await startGuiSession(uid, code, mode);
            jsonResponse(this, { ok: true, mode, ...result });
        } catch (e: any) {
            jsonResponse(this, { ok: false, error: e?.message || String(e) });
        }
    }
}

class IDEPyguiStopHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        if (!uid) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const body = this.request.body || {};
        let sid = String(body.sid || '');
        if (!sid) {
            const own = guiSessionOfUid(uid);
            sid = own ? own.sid : '';
        }
        const session = guiSessions.get(sid);
        if (session && session.uid === uid) await stopGuiSession(sid);
        jsonResponse(this, { ok: true });
    }
}

class IDEPyguiFrameHandler extends Handler {
    async get() {
        const uid = this.user?._id || 0;
        const sid = String(this.args.sid || '');
        const session = guiSessions.get(sid);
        if (!uid || !session || session.uid !== uid) {
            this.response.status = 404;
            binaryResponse(this, Buffer.alloc(0), 'text/plain');
            return;
        }
        session.lastActive = Date.now();

        // 浏览器带上 since=<上一帧 seq>，这里就等采集器真正产出新帧再返回（长轮询）。
        // 这样每张图只推一次，既不重复解码，也不会让请求空转打满 CPU。
        const rawSince = Number(this.request.query?.since);
        const since = Number.isFinite(rawSince) ? rawSince : -1;
        const framePath = path.join(session.dir, 'frame.jpg');
        const metaPath = path.join(session.dir, 'meta.json');
        const readMeta = async (): Promise<any> => {
            try { return JSON.parse(await fs.readFile(metaPath, 'utf8')); } catch (e) { return null; }
        };

        let meta: any = await readMeta();
        const deadline = Date.now() + 400;
        while (meta && since >= 0 && Number(meta.seq || 0) <= since && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 16));
            meta = await readMeta();
        }

        // 等到超时还是没有新帧（程序静止或已退出）：回 204，不重复传同一张图
        if (meta && since >= 0 && Number(meta.seq || 0) <= since) {
            this.response.status = 204;
            this.response.addHeader('X-Gui-Box', `${meta.x},${meta.y},${meta.w},${meta.h}`);
            this.response.addHeader('X-Gui-Seq', String(meta.seq || 0));
            this.response.addHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            binaryResponse(this, Buffer.alloc(0), 'text/plain');
            return;
        }

        let buf: Buffer | null = null;
        // 第一帧可能要等采集器热身，最多再等 1.5 秒
        for (let i = 0; i < 15; i++) {
            try { buf = await fs.readFile(framePath); } catch (e) { buf = null; }
            if (buf) break;
            await new Promise((r) => setTimeout(r, 100));
        }
        if (!buf) {
            this.response.status = 404;
            binaryResponse(this, Buffer.alloc(0), 'text/plain');
            return;
        }
        if (meta) {
            this.response.addHeader('X-Gui-Box', `${meta.x},${meta.y},${meta.w},${meta.h}`);
            this.response.addHeader('X-Gui-Seq', String(meta.seq || 0));
        }
        this.response.addHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        this.response.addHeader('Pragma', 'no-cache');
        binaryResponse(this, buf, 'image/jpeg');
    }
}

class IDEPyguiInputHandler extends Handler {
    async post() {
        const uid = this.user?._id || 0;
        const body = this.request.body || {};
        const sid = String(body.sid || '');
        const session = guiSessions.get(sid);
        if (!uid || !session || session.uid !== uid) {
            jsonResponse(this, { ok: false, error: '会话不存在或已过期' });
            return;
        }
        session.lastActive = Date.now();
        const kind = String(body.type || '');
        const x = Math.max(0, Math.min(GUI_SCREEN_W - 1, Math.round(Number(body.x) || 0)));
        const y = Math.max(0, Math.min(GUI_SCREEN_H - 1, Math.round(Number(body.y) || 0)));
        const button = [1, 2, 3].includes(Number(body.button)) ? Number(body.button) : 1;

        try {
            if (kind === 'move') {
                if (session.moveBusy) { jsonResponse(this, { ok: true }); return; }
                session.moveBusy = true;
                runXdotool(session, ['mousemove', String(x), String(y)])
                    .finally(() => { session.moveBusy = false; });
            } else if (kind === 'click') {
                await runXdotool(session, ['mousemove', String(x), String(y), 'click', String(button)]);
            } else if (kind === 'down' || kind === 'up') {
                await runXdotool(session, [
                    'mousemove', String(x), String(y),
                    kind === 'down' ? 'mousedown' : 'mouseup', String(button),
                ]);
            } else if (kind === 'scroll') {
                const clicks = Math.max(1, Math.min(8, Math.abs(Math.round(Number(body.delta) || 1))));
                const args = ['mousemove', String(x), String(y)];
                for (let i = 0; i < clicks; i++) args.push('click', Number(body.delta) < 0 ? '4' : '5');
                runXdotool(session, args);
            } else if (kind === 'keydown' || kind === 'keyup') {
                const name = xdotoolSingleKeyName(String(body.key || ''));
                if (name) {
                    await runXdotool(session, [kind, name]);
                }
            } else if (kind === 'key') {
                const name = xdotoolKeyName(String(body.key || ''), {
                    ctrl: !!body.ctrl, alt: !!body.alt, shift: !!body.shift, meta: !!body.meta,
                });
                if (name) {
                    await runXdotool(session, ['key', '--clearmodifiers', name]);
                }
            } else if (kind === 'text') {
                const text = String(body.text || '').slice(0, 200);
                if (text) {
                    await runXdotool(session, ['type', '--clearmodifiers', '--delay', '0', '--', text]);
                }
            }
            jsonResponse(this, { ok: true });
        } catch (e: any) {
            jsonResponse(this, { ok: false, error: e?.message || String(e) });
        }
    }
}

class IDEPyguiStatusHandler extends Handler {
    async get() {
        const uid = this.user?._id || 0;
        const sid = String(this.args.sid || '');
        const session = guiSessions.get(sid);
        if (!uid || !session || session.uid !== uid) {
            jsonResponse(this, { ok: false, error: '会话不存在或已过期' });
            return;
        }
        session.lastActive = Date.now();
        const alive = !!(session.app && session.app.exitCode === null && !session.exitAt);
        jsonResponse(this, {
            ok: true,
            alive,
            display: session.display,
            startedAt: session.createdAt,
            log: session.log.slice(-4000),
        });
    }
}

// ---------------------------------------------------------------------------
// 运行排队与限流
// 站点是单进程 fork 模式，所以这里的计数就是全局的。三道闸：
//   1) 同一用户同时只允许一个任务在跑（防着开一堆标签页刷）
//   2) 同一用户两次运行之间要有最小间隔（防连点）
//   3) 全局同时运行数上限，满了就排队，排队超时给友好提示（防几十人同时编译把机器压垮）
// 阈值都可在「控制面板 → 系统设置」里改。
// ---------------------------------------------------------------------------

/** 当前正在执行的用户代码数量 */
let runningCount = 0;
/** 排队等名额的请求，FIFO */
const waitQueue: Array<{ fire: () => void }> = [];
/** 当前有任务在跑的身份标识 */
const runningUids = new Set<string>();
/** 每个身份上一次发起运行的时间戳 */
const lastRunAt = new Map<string, number>();

interface LimitConfig {
    maxParallel: number;
    cooldownMs: number;
    queueTimeoutMs: number;
}

function limitConfig(): LimitConfig {
    const num = (key: string, fallback: number) => {
        const v = Number(SystemModel.get(key));
        return Number.isFinite(v) && v >= 0 ? v : fallback;
    };
    return {
        maxParallel: Math.max(1, num('ide.maxParallel', 4)),
        cooldownMs: num('ide.runCooldownMs', 1500),
        queueTimeoutMs: num('ide.queueTimeoutMs', 8000),
    };
}

/** 取一个运行名额；名额满了就排队，等待超过 waitMs 返回 false */
function acquireSlot(maxParallel: number, waitMs: number): Promise<boolean> {
    if (runningCount < maxParallel) {
        runningCount += 1;
        return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
        let settled = false;
        let waiter: { fire: () => void };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            const i = waitQueue.indexOf(waiter);
            if (i >= 0) waitQueue.splice(i, 1);
            resolve(false);
        }, waitMs);
        waiter = {
            fire: () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(true);
            },
        };
        waitQueue.push(waiter);
    });
}

/** 归还名额：有人排队就直接转交，否则才减计数 */
function releaseSlot(): void {
    const next = waitQueue.shift();
    if (next) next.fire();
    else runningCount = Math.max(0, runningCount - 1);
}

/** 记录表别无限长大：超过 2000 条时清掉 10 分钟前的记录 */
function pruneLastRun(now: number): void {
    if (lastRunAt.size < 2000) return;
    const ttl = 10 * 60 * 1000;
    for (const [uid, at] of lastRunAt) {
        if (now - at > ttl) lastRunAt.delete(uid);
    }
}

/**
 * 限流用的身份标识。
 * 登录用户用 uid；未登录用户 uid 全是 0，如果混在一起会互相把对方卡住，所以退化成按 IP 区分。
 */
function rateKeyOf(handler: Handler): string {
    const uid = handler.user?._id || 0;
    if (uid) return `u${uid}`;
    const ip = (handler.request as any)?.ip || (handler as any)?.ctx?.request?.ip || '';
    return `ip${ip || 'unknown'}`;
}

class IDEExecuteHandler extends Handler {
    async post() {
        const code = String(this.request.body?.code ?? '');
        const language = String(this.request.body?.language ?? 'python');
        const stdin = String(this.request.body?.input ?? this.request.body?.stdin ?? '');
        try {
            if (language !== 'cpp') {
                jsonResponse(this, { success: false, error: '该接口只用于 C++；Python 由 /ide/pygui/start 或浏览器端执行' });
                return;
            }
            if (!code.trim()) {
                jsonResponse(this, { success: false, error: '代码为空，先写点东西再运行' });
                return;
            }
            if (code.length > CPP_MAX_CODE_LEN) {
                jsonResponse(this, { success: false, error: `代码过长（上限 ${CPP_MAX_CODE_LEN} 字符）` });
                return;
            }
            if (stdin.length > CPP_MAX_INPUT_LEN) {
                jsonResponse(this, { success: false, error: `运行输入过长（上限 ${CPP_MAX_INPUT_LEN} 字符）` });
                return;
            }

            const who = rateKeyOf(this);
            const { maxParallel, cooldownMs, queueTimeoutMs } = limitConfig();
            const now = Date.now();
            pruneLastRun(now);

            // 闸 1：同一个人同时只跑一个
            if (runningUids.has(who)) {
                jsonResponse(this, { success: false, error: '上一次运行还没结束，稍等一下再点。' });
                return;
            }
            // 闸 2：连点间隔
            const last = lastRunAt.get(who) || 0;
            if (cooldownMs > 0 && now - last < cooldownMs) {
                const left = Math.ceil((cooldownMs - (now - last)) / 1000);
                jsonResponse(this, { success: false, error: `点得太快了，请等 ${left} 秒再运行。` });
                return;
            }
            lastRunAt.set(who, now);

            // 闸 3：全局并发，满了排队
            const gotSlot = await acquireSlot(maxParallel, queueTimeoutMs);
            if (!gotSlot) {
                jsonResponse(this, { success: false, error: '当前运行的人比较多，请稍后再试。' });
                return;
            }

            runningUids.add(who);
            try {
                const result = await executeCpp(code, stdin);
                jsonResponse(this, { success: true, ...result });
            } finally {
                runningUids.delete(who);
                releaseSlot();
            }
        } catch (error: any) {
            jsonResponse(this, { success: false, error: error?.message || String(error) });
        }
    }
}

// ---------------------------------------------------------------------------
// 通用作品接口（Python / C++ / ScratchJr / Scratch 列表）
// ---------------------------------------------------------------------------

class IDEProjectListHandler extends Handler {
    async get() {
        if (!this.user._id) {
            jsonResponse(this, { ok: false, projects: [] });
            return;
        }
        const language = this.args.language as Language | undefined;
        const filter: any = { owner: this.user._id, domainId: this.domain._id };
        if (language) filter.language = languageFilter(language);
        const docs = await projectColl()
            .find(filter, { projection: { code: 0 } })
            .sort({ updateAt: -1 })
            .limit(200)
            .toArray();
        jsonResponse(this, {
            ok: true,
            projects: docs.map((d) => ({
                pid: d.pid,
                language: normalizeLanguage(d.language),
                title: d.title,
                hasThumb: !!d.hasThumb,
                shared: !!d.shared,
                updateAt: d.updateAt,
            })),
        });
    }
}

class IDEProjectLoadHandler extends Handler {
    async get() {
        const pid = Number(this.args.pid);
        const doc = await projectColl().findOne({ pid, domainId: this.domain._id });
        if (!doc || (doc.owner !== this.user._id && !doc.shared)) {
            jsonResponse(this, { ok: false, error: '作品不存在或无权访问' });
            return;
        }
        jsonResponse(this, {
            ok: true,
            project: {
                pid: doc.pid,
                language: normalizeLanguage(doc.language),
                title: doc.title,
                binary: !!doc.binary,
                code: doc.code,
                shared: !!doc.shared,
            },
        });
    }
}

/** 原始内容下载（ScratchJr 通过 filepath 拉取 .sjr；也用于导出） */
class IDEProjectRawHandler extends Handler {
    async get() {
        const pid = Number(this.args.pid);
        const doc = await projectColl().findOne({ pid, domainId: this.domain._id });
        if (!doc || (doc.owner !== this.user._id && !doc.shared)) {
            this.response.status = 404;
            this.response.type = 'text/plain';
            this.response.body = 'not found';
            return;
        }
        if (doc.binary) {
            binaryResponse(this, Buffer.from(String(doc.code), 'base64'), 'application/octet-stream');
        } else {
            this.response.template = null as any;
            this.response.type = 'application/json';
            this.response.body = typeof doc.code === 'string' ? doc.code : JSON.stringify(doc.code);
        }
    }
}

class IDEProjectSaveHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const body = this.request.body || {};
        // 旧作品（history: pygui）保存时统一归到 python
        const language = normalizeLanguage(String(body.language || 'python'));
        if (!(LANGUAGES as readonly string[]).includes(language)) {
            jsonResponse(this, { ok: false, error: '不支持的语言' });
            return;
        }
        const title = String(body.title || '未命名作品').slice(0, 100);
        const binary = !!body.binary;
        const code = typeof body.code === 'string' ? body.code : JSON.stringify(body.code ?? '');
        const thumb: string | undefined = typeof body.thumb === 'string' ? body.thumb : undefined;

        let pid = Number(body.pid) || 0;
        const now = new Date();

        if (pid) {
            const doc = await projectColl().findOne({ pid, domainId: this.domain._id });
            if (!doc || doc.owner !== this.user._id) {
                jsonResponse(this, { ok: false, error: '作品不存在或无权修改' });
                return;
            }
            await projectColl().updateOne(
                { pid },
                {
                    $set: {
                        title, code, binary, language, updateAt: now, hasThumb: !!(thumb || doc.hasThumb),
                    },
                },
            );
        } else {
            pid = await nextPid();
            await projectColl().insertOne({
                pid,
                domainId: this.domain._id,
                owner: this.user._id,
                language,
                title,
                code,
                binary,
                shared: 0,
                views: 0,
                hasThumb: !!thumb,
                createAt: now,
                updateAt: now,
            } as any);
        }

        if (thumb) {
            const base64 = thumb.includes(',') ? thumb.split(',').pop()! : thumb;
            await saveAsset(`thumb:${pid}`, Buffer.from(base64, 'base64'));
        }

        jsonResponse(this, { ok: true, pid });
    }
}

class IDEProjectDeleteHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const pid = Number(this.request.body?.pid);
        const res = await projectColl().deleteOne({ pid, owner: this.user._id, domainId: this.domain._id });
        await assetColl().deleteOne({ _id: `thumb:${pid}` } as any);
        jsonResponse(this, { ok: res.deletedCount > 0 });
    }
}

class IDEProjectThumbHandler extends Handler {
    async get() {
        const pid = Number(this.args.pid);
        const doc = await assetColl().findOne({ _id: `thumb:${pid}` } as any);
        if (!doc) {
            this.response.status = 404;
            this.response.body = '';
            return;
        }
        binaryResponse(this, doc.data.buffer ? Buffer.from(doc.data.buffer) : Buffer.from(doc.data), 'image/png');
    }
}

async function saveAsset(id: string, buf: Buffer) {
    await (assetColl() as any).updateOne(
        { _id: id },
        { $set: { data: buf, size: buf.length, updateAt: new Date() } },
        { upsert: true },
    );
}

/** GET /ide/showcase —— 公开作品列表（入口页 / 首页模块的作品展示） */
class IDEShowcaseHandler extends Handler {
    async get() {
        const query = this.request.query || {};
        const language = String(query.language || '');
        const keyword = String(query.q || '').trim();
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.min(24, Math.max(1, Number(query.limit) || 8));

        const filter: any = { domainId: this.domain._id, shared: { $gt: 0 } };
        if ((LANGUAGES as readonly string[]).includes(language)) filter.language = languageFilter(language);
        if (keyword) filter.title = { $regex: escapeRegExp(keyword), $options: 'i' };

        const total = await projectColl().countDocuments(filter);
        const docs = await projectColl()
            .find(filter, { projection: { code: 0 } })
            .sort({ views: -1, updateAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();

        const uids = Array.from(new Set(docs.map((d) => d.owner))) as number[];
        const udict: any = uids.length ? await UserModel.getList(this.domain._id, uids) : {};

        jsonResponse(this, {
            ok: true,
            total,
            page,
            limit,
            items: docs.map((d) => {
                const u = udict[d.owner];
                const lang = normalizeLanguage(d.language);
                const meta = LANGUAGE_META[lang as Language];
                return {
                    pid: d.pid,
                    language: lang,
                    languageLabel: meta ? meta.label : lang,
                    title: d.title || '未命名作品',
                    ownerName: u ? (u.displayName || u.uname) : `用户 ${d.owner}`,
                    views: d.views || 0,
                    hasThumb: !!d.hasThumb,
                    cover: meta ? meta.cover : '',
                    updateAt: d.updateAt,
                };
            }),
        });
    }
}

/** POST /ide/project/share —— 公开 / 取消公开作品（公开后才会出现在作品展示中） */
class IDEProjectShareHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { ok: false, error: '请先登录' });
            return;
        }
        const pid = Number(this.request.body?.pid);
        const shared = Number(this.request.body?.shared) ? 1 : 0;
        const res = await projectColl().updateOne(
            { pid, owner: this.user._id, domainId: this.domain._id },
            { $set: { shared, updateAt: new Date() } },
        );
        jsonResponse(this, { ok: res.matchedCount > 0, shared });
    }
}

// ---------------------------------------------------------------------------
// Scratch 编辑器配套接口
// ---------------------------------------------------------------------------

class ScratchLibraryHandler extends Handler {
    kind = 'sprite';

    async post() {
        const body = this.request.body || {};
        const {
            tag, filter, tagId, offset, limit,
        } = parseLibQuery(body);
        const all = await loadLibrary(this.kind);
        let list = all;
        if (filter) {
            const kw = filter.toLowerCase();
            list = list.filter((i) => String(i.name || '').toLowerCase().includes(kw)
                || (Array.isArray(i.tags) && i.tags.some((t: string) => String(t).toLowerCase().includes(kw))));
        }
        const page = list.slice(offset, offset + limit);

        let data: any[];
        if (this.kind === 'sprites') {
            data = page.map((i, idx) => ({ id: offset + idx + 1, name: i.name, json: JSON.stringify(i) }));
        } else if (this.kind === 'sounds') {
            data = page.map((i, idx) => ({
                id: offset + idx + 1,
                name: i.name,
                md5: assetName(i),
                format: (i.dataFormat || '').toLowerCase() || 'wav',
                rate: i.rate,
                sampleCount: i.sampleCount,
            }));
        } else {
            data = page.map((i, idx) => ({
                id: offset + idx + 1,
                name: i.name,
                md5: assetName(i),
                info0: i.rotationCenterX,
                info1: i.rotationCenterY,
                info2: i.bitmapResolution,
            }));
        }

        const tags = tag ? this.buildTags(all) : [];
        jsonResponse(this, { status: 'ok', data, tags });
    }

    buildTags(all: any[]) {
        const map = new Map<string, number>();
        for (const item of all) {
            for (const t of item.tags || []) {
                if (!map.has(t)) map.set(t, map.size + 1);
            }
        }
        return [...map.entries()].map(([t, id]) => ({ id, tag: t }));
    }
}

class ScratchSpriteLibraryHandler extends ScratchLibraryHandler { kind = 'sprites'; }
class ScratchCostumeLibraryHandler extends ScratchLibraryHandler { kind = 'costumes'; }
class ScratchBackdropLibraryHandler extends ScratchLibraryHandler { kind = 'backdrops'; }
class ScratchSoundLibraryHandler extends ScratchLibraryHandler { kind = 'sounds'; }

class ScratchRandomHandler extends Handler {
    kind = 'sprite';

    async post() {
        let file = 'sprites';
        if (this.kind === 'costume') file = 'costumes';
        else if (this.kind === 'backdrop') file = 'backdrops';
        else if (this.kind === 'sound') file = 'sounds';
        const all = await loadLibrary(file);
        const item = pickRandom(all);
        if (!item) {
            jsonResponse(this, { status: 'err', data: {} });
            return;
        }
        let data: any;
        if (this.kind === 'sprite') data = { name: item.name, json: JSON.stringify(item) };
        else if (this.kind === 'sound') {
            data = {
                name: item.name,
                md5: assetName(item),
                format: (item.dataFormat || '').toLowerCase() || 'wav',
                rate: item.rate,
                sampleCount: item.sampleCount,
            };
        } else {
            data = {
                name: item.name,
                md5: assetName(item),
                info0: item.rotationCenterX,
                info1: item.rotationCenterY,
                info2: item.bitmapResolution,
            };
        }
        jsonResponse(this, { status: 'ok', data });
    }
}

class ScratchRandomSpriteHandler extends ScratchRandomHandler { kind = 'sprite'; }
class ScratchRandomCostumeHandler extends ScratchRandomHandler { kind = 'costume'; }
class ScratchRandomBackdropHandler extends ScratchRandomHandler { kind = 'backdrop'; }
class ScratchRandomSoundHandler extends ScratchRandomHandler { kind = 'sound'; }

/** GET /scratch/assets/:filename —— 先查用户上传素材，再回落到内置素材库 */
class ScratchAssetHandler extends Handler {
    async get() {
        const filename = path.basename(String(this.args.filename || ''));
        if (!filename) {
            this.response.status = 404;
            this.response.body = '';
            return;
        }
        const doc = await assetColl().findOne({ _id: `asset:${filename}` } as any);
        if (doc) {
            const buf = doc.data?.buffer ? Buffer.from(doc.data.buffer) : Buffer.from(doc.data);
            binaryResponse(this, buf, mimeOf(filename));
            return;
        }
        try {
            const buf = await fs.readFile(path.join(SCRATCH_ASSET_DIR, filename));
            binaryResponse(this, buf, mimeOf(filename));
        } catch (e) {
            this.response.status = 404;
            this.response.type = 'text/plain';
            this.response.body = '';
        }
    }

    async post() {
        const filename = path.basename(String(this.args.filename || ''));
        if (!filename) {
            jsonResponse(this, { status: 'err' });
            return;
        }
        const buf = await readRawBody(this.context);
        if (buf.length) await saveAsset(`asset:${filename}`, buf);
        jsonResponse(this, { status: 'ok' });
    }
}

/** POST /scratch/project/:projectid —— 载入作品 JSON 源码 */
class ScratchProjectGetHandler extends Handler {
    async post() {
        const pid = Number(this.args.projectid) || 0;
        const doc = await scratchProjectDoc(pid, this.user._id, this.domain._id);
        if (!doc) {
            jsonResponse(this, { status: '作品不存在或无权打开' });
            return;
        }
        jsonResponse(this, { status: 'ok', src: doc });
    }
}

/** POST /scratch/projects —— 新建作品 */
class ScratchProjectCreateHandler extends Handler {
    async post() {
        if (!this.user._id) {
            this.response.status = 404;
            jsonResponse(this, { status: 'err' });
            return;
        }
        const body = this.request.body;
        if (!body) {
            this.response.status = 404;
            jsonResponse(this, { status: 'err' });
            return;
        }
        const title = String(this.args.title || '新作品').slice(0, 100);
        const pid = await nextPid();
        const now = new Date();
        await projectColl().insertOne({
            pid,
            domainId: this.domain._id,
            owner: this.user._id,
            language: 'scratch',
            title,
            code: JSON.stringify(body),
            binary: false,
            shared: 0,
            views: 0,
            hasThumb: false,
            createAt: now,
            updateAt: now,
        } as any);
        jsonResponse(this, { status: 'ok', id: pid });
    }
}

/** PUT /scratch/projects/:projectid —— 保存作品 JSON 源码 */
class ScratchProjectUpdateHandler extends Handler {
    async put() {
        if (!this.user._id) {
            this.response.status = 404;
            jsonResponse(this, { status: 'err' });
            return;
        }
        const pid = Number(this.args.projectid);
        const doc = await projectColl().findOne({ pid, language: 'scratch' });
        if (!doc || doc.owner !== this.user._id) {
            this.response.status = 404;
            jsonResponse(this, { status: 'err' });
            return;
        }
        await projectColl().updateOne(
            { pid },
            { $set: { code: JSON.stringify(this.request.body ?? {}), updateAt: new Date() } },
        );
        jsonResponse(this, { status: 'ok' });
    }
}

/** POST /scratch/saveProjcetTitle —— 保存标题 */
class ScratchSaveTitleHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { status: 'err' });
            return;
        }
        const pid = Number(this.request.body?.id);
        const title = String(this.request.body?.title || '').slice(0, 100);
        const res = await projectColl().updateOne(
            { pid, owner: this.user._id, language: 'scratch' },
            { $set: { title, updateAt: new Date() } },
        );
        jsonResponse(this, { status: res.matchedCount ? 'ok' : 'err' });
    }
}

/** POST /scratch/thumbnail/:projectid —— 保存缩略图（image/png 原始二进制） */
class ScratchThumbnailHandler extends Handler {
    async post() {
        const pid = Number(this.args.projectid);
        if (this.user._id) {
            const doc = await projectColl().findOne({ pid, owner: this.user._id, language: 'scratch' });
            if (doc) {
                const buf = await readRawBody(this.context);
                if (buf.length) {
                    await saveAsset(`thumb:${pid}`, buf);
                    await projectColl().updateOne({ pid }, { $set: { hasThumb: true } });
                }
            }
        }
        jsonResponse(this, { status: 'ok' });
    }
}

/** GET /scratch_slt/:projectid —— 作品缩略图 */
class ScratchThumbnailServeHandler extends Handler {
    async get() {
        const pid = Number(this.args.projectid);
        const doc = await assetColl().findOne({ _id: `thumb:${pid}` } as any);
        if (!doc) {
            this.response.status = 404;
            this.response.body = '';
            return;
        }
        binaryResponse(this, doc.data?.buffer ? Buffer.from(doc.data.buffer) : Buffer.from(doc.data), 'image/png');
    }
}

/** POST /scratch/getMyProjectLibrary —— 我的作品列表 */
class ScratchMyProjectsHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { status: 'err', data: [] });
            return;
        }
        const body = this.request.body || {};
        const offset = Number(body.l) || 0;
        const limit = Number(body.n) || 20;
        const filter: any = { owner: this.user._id, domainId: this.domain._id, language: 'scratch' };
        if (Number(body.t) === 0) filter.shared = 0;
        else if (Number(body.t) === 1) filter.shared = { $gt: 0 };
        if (body.f) filter.title = { $regex: String(body.f), $options: 'i' };

        const docs = await projectColl()
            .find(filter, { projection: { code: 0 } })
            .sort({ updateAt: -1 })
            .skip(offset)
            .limit(limit)
            .toArray();
        jsonResponse(this, {
            status: 'ok',
            data: docs.map((d) => ({ id: d.pid, title: d.title, time: d.updateAt, state: d.shared || 0 })),
        });
    }
}

/** POST /scratch/getYxProjectLibrary —— 优秀作品（本站暂直接返回分享作品） */
class ScratchFeaturedProjectsHandler extends Handler {
    async post() {
        const body = this.request.body || {};
        const offset = Number(body.l) || 0;
        const limit = Number(body.n) || 20;
        const docs = await projectColl()
            .find(
                { domainId: this.domain._id, language: 'scratch', shared: { $gt: 0 } },
                { projection: { code: 0 } },
            )
            .sort({ views: -1, updateAt: -1 })
            .skip(offset)
            .limit(limit)
            .toArray();
        jsonResponse(this, {
            status: 'ok',
            data: docs.map((d) => ({
                id: d.pid, title: d.title, view_count: d.views || 0, authorid: d.owner, nickname: '',
            })),
        });
    }
}

/** POST /scratch/shareProject/:projectid —— 分享 / 取消分享 */
class ScratchShareHandler extends Handler {
    async post() {
        if (!this.user._id) {
            jsonResponse(this, { status: 'x' });
            return;
        }
        const pid = Number(this.args.projectid);
        const shared = Number(this.request.body?.s) === 1 ? 1 : 0;
        const res = await projectColl().updateOne(
            { pid, owner: this.user._id, language: 'scratch' },
            { $set: { shared, updateAt: new Date() } },
        );
        jsonResponse(this, { status: res.matchedCount ? 'ok' : 'x' });
    }
}

// ---------------------------------------------------------------------------
// 管理员控制台：作品管理 + 公共素材库（造型 / 背景 / 声音）
// 权限：路由层用 PRIV.PRIV_EDIT_SYSTEM 拦，未登录的访问者会被框架直接挡掉
// ---------------------------------------------------------------------------

const CUSTOM_KINDS = ['costumes', 'backdrops', 'sounds'] as const;

const IMAGE_EXT = ['png', 'jpg', 'svg'];
const SOUND_EXT = ['wav', 'mp3'];
const MAX_ASSET_SIZE = 12 * 1024 * 1024;

const KIND_LABEL: Record<string, string> = {
    costumes: '造型',
    backdrops: '背景',
    sounds: '声音',
};

function extOf(filename: string) {
    const i = filename.lastIndexOf('.');
    const ext = i < 0 ? '' : filename.slice(i + 1).toLowerCase();
    return ext === 'jpeg' ? 'jpg' : ext;
}

/**
 * 读出图片的原始像素尺寸（用来算 Scratch 造型的旋转中心）。
 * 造型库里的约定：rotationCenterX/Y = 图片原始像素尺寸的一半；SVG 的 bitmapResolution 为 1，位图为 2。
 */
function imageSize(buf: Buffer, ext: string): { w: number, h: number } | null {
    if (ext === 'svg') {
        const text = buf.toString('utf8', 0, Math.min(buf.length, 8192));
        // width="120" / width="120px"，写成百分比或其他相对单位时匹配不上，会回落到 viewBox
        const w = /\bwidth\s*=\s*["']([\d.]+)(?:px|pt|mm|cm|in)?\s*["']/i.exec(text);
        const h = /\bheight\s*=\s*["']([\d.]+)(?:px|pt|mm|cm|in)?\s*["']/i.exec(text);
        if (w && h) return { w: Number(w[1]), h: Number(h[1]) };
        const vb = /\bviewBox\s*=\s*["']\s*[-\d.eE]+[\s,]+[-\d.eE]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
        if (vb) return { w: Number(vb[1]), h: Number(vb[2]) };
        return null;
    }
    if (buf.length >= 24 && buf.toString('ascii', 1, 4) === 'PNG') {
        return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
        let off = 2;
        while (off + 8 < buf.length) {
            if (buf[off] !== 0xFF) { off += 1; continue; }
            const marker = buf[off + 1];
            if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { off += 2; continue; }
            const len = buf.readUInt16BE(off + 2);
            if (len < 2) return null;
            // SOF0..SOF15 里有尺寸，但 C4(C4 表) / C8(JPEG 扩展) / CC(算术编码表) 不是
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                return { h: buf.readUInt16BE(off + 5), w: buf.readUInt16BE(off + 7) };
            }
            off += 2 + len;
        }
        return null;
    }
    return null;
}

/** 读 WAV 的采样率与样本数 */
function wavInfo(buf: Buffer): { rate: number, sampleCount: number } | null {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12;
    let rate = 0;
    let channels = 0;
    let bits = 0;
    let dataSize = 0;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        if (id === 'fmt ' && off + 24 <= buf.length) {
            channels = buf.readUInt16LE(off + 10);
            rate = buf.readUInt32LE(off + 12);
            bits = buf.readUInt16LE(off + 22);
        } else if (id === 'data') {
            dataSize = Math.min(size, buf.length - off - 8);
        }
        off += 8 + size + (size % 2);
    }
    if (!rate || !channels || !bits) return null;
    return { rate, sampleCount: Math.floor(dataSize / ((channels * bits) / 8)) };
}

const MP3_BITRATE_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATE_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_RATES: Record<number, number[]> = {
    3: [44100, 48000, 32000], // MPEG1
    2: [22050, 24000, 16000], // MPEG2
    0: [11025, 12000, 8000], // MPEG2.5
};

/** 读 MP3 的采样率与样本数：优先用 Xing/Info 头，否则逐帧统计（CBR / VBR 都适用） */
function mp3Info(buf: Buffer): { rate: number, sampleCount: number } | null {
    let start = 0;
    if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'ID3') {
        const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
        start = 10 + size;
        if (start >= buf.length) start = 0;
    }
    const headerOf = (i: number) => {
        if (i + 4 > buf.length) return null;
        const h = buf.readUInt32BE(i);
        if ((h & 0xffe00000) !== 0xffe00000) return null;
        const ver = (h >> 19) & 3;
        const layer = (h >> 17) & 3;
        const brIdx = (h >> 12) & 15;
        const srIdx = (h >> 10) & 3;
        if (ver === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
        return { ver, brIdx, srIdx, padding: (h >> 9) & 1 };
    };
    let first = -1;
    for (let i = start; i + 4 <= buf.length && i < start + 65536; i++) {
        if (headerOf(i)) { first = i; break; }
    }
    if (first < 0) return null;
    const head = headerOf(first)!;
    const rates = MP3_RATES[head.ver];
    if (!rates) return null;
    const sampleRate = rates[head.srIdx];
    const samplesPerFrame = head.ver === 3 ? 1152 : 576;
    const bitrateTable = head.ver === 3 ? MP3_BITRATE_V1L3 : MP3_BITRATE_V2L3;

    // protection 位（bit16）为 0 时帧头后跟 2 字节 CRC，Xing/Info 头要往后挪
    const hasCrc = !((buf.readUInt32BE(first) >> 16) & 1);
    const xingOff = first + 4 + (hasCrc ? 2 : 0);
    if (xingOff + 12 <= buf.length) {
        const tag = buf.toString('ascii', xingOff, xingOff + 4);
        if (tag === 'Xing' || tag === 'Info') {
            const flags = buf.readUInt32BE(xingOff + 4);
            if (flags & 1) {
                const frames = buf.readUInt32BE(xingOff + 8);
                if (frames > 0) return { rate: sampleRate, sampleCount: frames * samplesPerFrame };
            }
        }
    }

    let pos = first;
    let frames = 0;
    while (pos + 4 <= buf.length && frames < 3000000) {
        const h = headerOf(pos);
        if (!h) break;
        const bitrate = bitrateTable[h.brIdx];
        if (!bitrate) break;
        // 帧长 = 每帧样本数 / 8 * 码率 / 采样率 + padding（MPEG1 即 144*bitrate/rate）
        const frameLen = Math.floor(((samplesPerFrame / 8) * bitrate * 1000) / sampleRate) + h.padding;
        if (frameLen <= 4) break;
        frames += 1;
        pos += frameLen;
    }
    if (!frames) return null;
    return { rate: sampleRate, sampleCount: frames * samplesPerFrame };
}

/** GET /ide/admin —— 管理员控制台页面 */
class IDEAdminHandler extends Handler {
    async get() {
        if (!isAdminUser(this.user)) throw new ForbiddenError('没有后台管理权限');
        this.response.template = 'ide_admin.html';
        this.response.body = {
            languages: languageList(),
            kinds: CUSTOM_KINDS.map((k) => ({ kind: k, label: KIND_LABEL[k] })),
        };
    }
}

/** GET /ide/admin/projects —— 全站作品列表（筛选 + 分页 + 作者昵称） */
class IDEAdminProjectsHandler extends Handler {
    async get() {
        if (!requireAdmin(this)) return;
        const query = this.request.query || {};
        const language = String(query.language || '');
        const keyword = String(query.q || '').trim();
        const owner = Number(query.owner) || 0;
        const sharedRaw = query.shared === undefined || query.shared === '' ? '-1' : String(query.shared);
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));

        const filter: any = { domainId: this.domain._id };
        if ((LANGUAGES as readonly string[]).includes(language)) filter.language = languageFilter(language);
        if (keyword) filter.title = { $regex: escapeRegExp(keyword), $options: 'i' };
        if (owner) filter.owner = owner;
        if (sharedRaw === '0') filter.shared = { $not: { $gt: 0 } };
        else if (sharedRaw === '1') filter.shared = { $gt: 0 };

        const total = await projectColl().countDocuments(filter);
        const docs = await projectColl()
            .find(filter, { projection: { code: 0 } })
            .sort({ updateAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();

        const uids = Array.from(new Set(docs.map((d) => d.owner))) as number[];
        const udict: any = uids.length ? await UserModel.getList(this.domain._id, uids) : {};

        jsonResponse(this, {
            ok: true,
            total,
            page,
            limit,
            items: docs.map((d) => {
                const u = udict[d.owner];
                const lang = normalizeLanguage(d.language);
                const meta = LANGUAGE_META[lang as Language];
                return {
                    pid: d.pid,
                    title: d.title || '未命名作品',
                    language: lang,
                    languageLabel: meta ? meta.label : lang,
                    owner: d.owner,
                    ownerName: u ? (u.displayName || u.uname) : `用户 ${d.owner}`,
                    shared: d.shared || 0,
                    views: d.views || 0,
                    hasThumb: !!d.hasThumb,
                    createAt: d.createAt,
                    updateAt: d.updateAt,
                };
            }),
        });
    }
}

/** POST /ide/admin/project/delete —— 删除任意作品（单个或批量） */
class IDEAdminProjectDeleteHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const body = this.request.body || {};
        let pids: number[] = [];
        if (Array.isArray(body.pids)) pids = body.pids.map((n: any) => Number(n));
        else if (body.pid !== undefined) pids = [Number(body.pid)];
        pids = pids.filter((n) => Number.isFinite(n) && n > 0);
        if (!pids.length) {
            jsonResponse(this, { ok: false, error: '没有选择要删除的作品' });
            return;
        }
        const res = await projectColl().deleteMany({ pid: { $in: pids }, domainId: this.domain._id });
        await assetColl().deleteMany({ _id: { $in: pids.map((p) => `thumb:${p}`) } } as any);
        jsonResponse(this, { ok: true, deleted: res.deletedCount });
    }
}

/** POST /ide/admin/project/share —— 设置任意作品的公开状态 */
class IDEAdminProjectShareHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const pid = Number(this.request.body?.pid);
        const shared = Number(this.request.body?.shared) ? 1 : 0;
        if (!pid) {
            jsonResponse(this, { ok: false, error: '缺少作品编号' });
            return;
        }
        const res = await projectColl().updateOne(
            { pid, domainId: this.domain._id },
            { $set: { shared, updateAt: new Date() } },
        );
        jsonResponse(this, { ok: res.matchedCount > 0, shared });
    }
}

/** GET /ide/admin/assets —— 公共素材列表 */
class IDEAdminAssetsHandler extends Handler {
    async get() {
        if (!requireAdmin(this)) return;
        const kind = String(this.request.query?.kind || '');
        const filter: any = {};
        if ((CUSTOM_KINDS as readonly string[]).includes(kind)) filter.kind = kind;
        const docs = await libraryColl().find(filter).sort({ createAt: -1 }).limit(500).toArray();
        const ids = docs.map((d: any) => `asset:${d.item?.md5ext}`);
        const blobs = ids.length
            ? await assetColl().find({ _id: { $in: ids } } as any, { projection: { size: 1 } }).toArray()
            : [];
        const sizeMap = new Map(blobs.map((b: any) => [b._id, b.size || 0]));
        const uids = Array.from(new Set(docs.map((d: any) => d.owner))) as number[];
        const udict: any = uids.length ? await UserModel.getList(this.domain._id, uids) : {};

        jsonResponse(this, {
            ok: true,
            items: docs.map((d: any) => {
                const u = udict[d.owner];
                return {
                    kind: d.kind,
                    kindLabel: KIND_LABEL[d.kind] || d.kind,
                    name: d.item?.name || '',
                    md5ext: d.item?.md5ext || '',
                    tags: d.item?.tags || [],
                    rate: d.item?.rate,
                    sampleCount: d.item?.sampleCount,
                    rotationCenterX: d.item?.rotationCenterX,
                    rotationCenterY: d.item?.rotationCenterY,
                    size: sizeMap.get(`asset:${d.item?.md5ext}`) || 0,
                    ownerName: u ? (u.displayName || u.uname) : `用户 ${d.owner}`,
                    createAt: d.createAt,
                };
            }),
        });
    }
}

/**
 * POST /ide/admin/asset/upload?kind=&name=&tags=&filename=
 * 请求体就是文件的原始二进制（和 Scratch 编辑器上传造型走的是同一条路），避免 base64 膨胀和 body 解析上限。
 */
class IDEAdminAssetUploadHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const query = this.request.query || {};
        const kind = String(query.kind || '');
        const name = String(query.name || '').trim().slice(0, 100);
        const tags = String(query.tags || '').split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean).slice(0, 20);
        const ext = extOf(String(query.filename || ''));

        if (!(CUSTOM_KINDS as readonly string[]).includes(kind)) {
            jsonResponse(this, { ok: false, error: '素材类型不对' });
            return;
        }
        if (!name) {
            jsonResponse(this, { ok: false, error: '素材名称不能为空' });
            return;
        }
        const allowed = kind === 'sounds' ? SOUND_EXT : IMAGE_EXT;
        if (!allowed.includes(ext)) {
            jsonResponse(this, { ok: false, error: `只支持 ${allowed.join(' / ')} 格式，当前是「${ext || '未知'}」` });
            return;
        }

        const buf = await readRawBody(this.context);
        if (!buf.length) {
            jsonResponse(this, { ok: false, error: '没有收到文件内容，请重新选择文件再上传' });
            return;
        }
        if (buf.length > MAX_ASSET_SIZE) {
            jsonResponse(this, { ok: false, error: `文件太大，上限 ${Math.round(MAX_ASSET_SIZE / 1024 / 1024)}MB` });
            return;
        }

        const assetId = createHash('md5').update(buf).digest('hex');
        const md5ext = `${assetId}.${ext}`;
        let item: any;

        if (kind === 'sounds') {
            const info = ext === 'wav' ? wavInfo(buf) : mp3Info(buf);
            if (!info || !info.rate || !info.sampleCount) {
                jsonResponse(this, { ok: false, error: `解析不了这个 ${ext.toUpperCase()} 的音频参数，换一个文件试试` });
                return;
            }
            // 内置声音库里的 wav 记作 dataFormat: ''，这里保持一致
            item = {
                name, tags, assetId, dataFormat: ext === 'wav' ? '' : 'mp3', md5ext, rate: info.rate, sampleCount: info.sampleCount,
            };
        } else {
            const size = imageSize(buf, ext);
            if (!size || !size.w || !size.h) {
                jsonResponse(this, { ok: false, error: '读不出这张图片的尺寸，建议换一张标准 png / jpg / svg' });
                return;
            }
            item = {
                name,
                tags,
                assetId,
                bitmapResolution: ext === 'svg' ? 1 : 2,
                dataFormat: ext,
                md5ext,
                rotationCenterX: size.w / 2,
                rotationCenterY: size.h / 2,
            };
        }

        await saveAsset(`asset:${md5ext}`, buf);
        await (libraryColl() as any).updateOne(
            { _id: `${kind}:${md5ext}` },
            { $set: { kind, item, owner: this.user._id, createAt: new Date() } },
            { upsert: true },
        );
        invalidateCustomLibrary(kind);
        jsonResponse(this, { ok: true, md5ext, size: buf.length });
    }
}

/** POST /ide/admin/asset/delete —— 从公共素材库里移除条目（文件本体保留，已经用过它的作品仍能打开） */
class IDEAdminAssetDeleteHandler extends Handler {
    async post() {
        if (!requireAdmin(this)) return;
        const body = this.request.body || {};
        const kind = String(body.kind || '');
        const md5ext = String(body.md5ext || '');
        if (!(CUSTOM_KINDS as readonly string[]).includes(kind) || !md5ext) {
            jsonResponse(this, { ok: false, error: '参数不对' });
            return;
        }
        const res = await libraryColl().deleteOne({ _id: `${kind}:${md5ext}` } as any);
        invalidateCustomLibrary(kind);
        jsonResponse(this, { ok: res.deletedCount > 0 });
    }
}

// ---------------------------------------------------------------------------
// 插件注册
// ---------------------------------------------------------------------------

export async function apply(ctx: Context) {
    ctx.inject(['setting'], (c) => {
        c.setting.SystemSetting(
            SettingModel.Setting('ide', 'ide.enabled', true, 'boolean', '启用在线编程', '在系统中启用在线编程功能', 0),
            SettingModel.Setting('ide', 'ide.maxOutput', 10000, 'number', '最大输出长度', 'IDE 最大输出字符数', 0),
            SettingModel.Setting('ide', 'ide.timeout', 30000, 'number', '执行超时时间', '代码执行超时时间（毫秒）', 0),
            SettingModel.Setting('ide', 'ide.enableCpp', true, 'boolean', '启用 C++ 支持', '允许用户使用 C++ 编程', 0),
            SettingModel.Setting('ide', 'ide.enableScratch', true, 'boolean', '启用 Scratch 支持', '允许用户使用 Scratch 图形化编程', 0),
            SettingModel.Setting('ide', 'ide.enableScratchJr', true, 'boolean', '启用 ScratchJr 支持', '允许用户使用 ScratchJr 图形化编程', 0),
            // 运行限流（只影响服务器端执行的 C++）
            SettingModel.Setting('ide', 'ide.maxParallel', 4, 'number', 'C++ 同时运行上限', '同时执行用户代码的最大数量，超出则排队等待', 0),
            SettingModel.Setting('ide', 'ide.queueTimeoutMs', 8000, 'number', '排队等待上限（毫秒）', '排队超过该时长仍未轮到时，提示「当前运行的人比较多」', 0),
            SettingModel.Setting('ide', 'ide.runCooldownMs', 1500, 'number', '同一用户运行间隔（毫秒）', '同一个人两次运行之间的最短间隔，防连点；填 0 关闭', 0),
        );
    });

    // 页面
    ctx.Route('ide', '/ide', IDEHomeHandler);
    ctx.Route('ide_examples', '/ide/examples', IDEExamplesHandler);
    ctx.Route('ide_execute', '/ide/execute', IDEExecuteHandler);
    // Python · GUI 互动：实时画面 + 鼠标键盘
    ctx.Route('ide_pygui_start', '/ide/pygui/start', IDEPyguiStartHandler);
    ctx.Route('ide_pygui_stop', '/ide/pygui/stop', IDEPyguiStopHandler);
    ctx.Route('ide_pygui_input', '/ide/pygui/input', IDEPyguiInputHandler);
    ctx.Route('ide_pygui_frame', '/ide/pygui/frame/:sid', IDEPyguiFrameHandler);
    ctx.Route('ide_pygui_status', '/ide/pygui/status/:sid', IDEPyguiStatusHandler);
    // 素材库：目录浏览 / 上传 / 新建文件夹 / 删除 / 读取原文件
    ctx.Route('ide_pygui_assets', '/ide/pygui/assets', IDEPyguiAssetsHandler);
    ctx.Route('ide_pygui_asset_mkdir', '/ide/pygui/assets/mkdir', IDEPyguiAssetMkdirHandler);
    ctx.Route('ide_pygui_asset_delete', '/ide/pygui/assets/delete', IDEPyguiAssetDeleteHandler);
    ctx.Route('ide_pygui_asset_file', '/ide/pygui/assets/file', IDEPyguiAssetFileHandler);
    // 公共素材库（像 Scratch 素材库，管理员维护）
    ctx.Route('ide_pygui_library', '/ide/pygui/library', IDEPyguiLibraryHandler);
    ctx.Route('ide_pygui_library_add', '/ide/pygui/library/add', IDEPyguiLibraryAddHandler);
    ctx.Route('ide_admin_gui_assets', '/ide/admin/gui-assets', IDEAdminGuiAssetsHandler);
    ctx.Route('ide_admin_gui_asset_upload', '/ide/admin/gui-asset/upload', IDEAdminGuiAssetUploadHandler);
    ctx.Route('ide_admin_gui_asset_delete', '/ide/admin/gui-asset/delete', IDEAdminGuiAssetDeleteHandler);
    ctx.Route('ide_showcase', '/ide/showcase', IDEShowcaseHandler);

    // 作品管理
    ctx.Route('ide_projects', '/ide/projects', IDEProjectListHandler);
    ctx.Route('ide_project_load', '/ide/project/load/:pid', IDEProjectLoadHandler);
    ctx.Route('ide_project_raw', '/ide/project/raw/:pid', IDEProjectRawHandler);
    ctx.Route('ide_project_save', '/ide/project/save', IDEProjectSaveHandler);
    ctx.Route('ide_project_delete', '/ide/project/delete', IDEProjectDeleteHandler);
    ctx.Route('ide_project_share', '/ide/project/share', IDEProjectShareHandler);
    ctx.Route('ide_project_thumb', '/ide/project/thumb/:pid', IDEProjectThumbHandler);

    // 管理员控制台（作品 + 公共素材库）：只给超管
    ctx.Route('ide_admin', '/ide/admin', IDEAdminHandler);
    ctx.Route('ide_admin_projects', '/ide/admin/projects', IDEAdminProjectsHandler);
    ctx.Route('ide_admin_project_delete', '/ide/admin/project/delete', IDEAdminProjectDeleteHandler);
    ctx.Route('ide_admin_project_share', '/ide/admin/project/share', IDEAdminProjectShareHandler);
    ctx.Route('ide_admin_assets', '/ide/admin/assets', IDEAdminAssetsHandler);
    ctx.Route('ide_admin_asset_upload', '/ide/admin/asset/upload', IDEAdminAssetUploadHandler);
    ctx.Route('ide_admin_asset_delete', '/ide/admin/asset/delete', IDEAdminAssetDeleteHandler);

    // 单语言独立页面（必须放在所有 /ide/<固定名> 路由之后）
    ctx.Route('ide_language', '/ide/:language', IDELanguageHandler);

    // Scratch 编辑器接口
    ctx.Route('scratch_getSprLib', '/scratch/getSpriteLibrary', ScratchSpriteLibraryHandler);
    ctx.Route('scratch_getCosLib', '/scratch/getCostumeLibrary', ScratchCostumeLibraryHandler);
    ctx.Route('scratch_getBckLib', '/scratch/getBackdropLibrary', ScratchBackdropLibraryHandler);
    ctx.Route('scratch_getSndLib', '/scratch/getSoundLibrary', ScratchSoundLibraryHandler);
    ctx.Route('scratch_getRndSpr', '/scratch/getRandomSprite', ScratchRandomSpriteHandler);
    ctx.Route('scratch_getRndCos', '/scratch/getRandomCostume', ScratchRandomCostumeHandler);
    ctx.Route('scratch_getRndBck', '/scratch/getRandomBackdrop', ScratchRandomBackdropHandler);
    ctx.Route('scratch_getRndSnd', '/scratch/getRandomSound', ScratchRandomSoundHandler);
    ctx.Route('scratch_asset', '/scratch/assets/:filename', ScratchAssetHandler);
    ctx.Route('scratch_project_get', '/scratch/project/:projectid', ScratchProjectGetHandler);
    ctx.Route('scratch_projects_create', '/scratch/projects', ScratchProjectCreateHandler);
    ctx.Route('scratch_projects_update', '/scratch/projects/:projectid', ScratchProjectUpdateHandler);
    ctx.Route('scratch_save_title', '/scratch/saveProjcetTitle', ScratchSaveTitleHandler);
    ctx.Route('scratch_thumbnail_save', '/scratch/thumbnail/:projectid', ScratchThumbnailHandler);
    ctx.Route('scratch_thumbnail_serve', '/scratch_slt/:projectid', ScratchThumbnailServeHandler);
    ctx.Route('scratch_my_projects', '/scratch/getMyProjectLibrary', ScratchMyProjectsHandler);
    ctx.Route('scratch_featured', '/scratch/getYxProjectLibrary', ScratchFeaturedProjectsHandler);
    ctx.Route('scratch_share', '/scratch/shareProject/:projectid', ScratchShareHandler);

    // 顶部菜单已瘦身：不再往 Nav 注入「在线编程」，改为在「编程学习导航」页里放入口
    ctx.injectUI('ControlPanel', 'ide', { icon: 'code' });

    // 定时回收闲置的图形会话；进程重启后顺便清理上一次的残留
    if (!guiSweeperStarted) {
        guiSweeperStarted = true;
        if (!guiStaleCleaned) {
            guiStaleCleaned = true;
            cleanupStaleGuiSessions().catch(() => { /* ignore */ });
        }
        setInterval(guiSweep, 30000).unref();
    }

    ctx.i18n.load('zh', {
        ide: '在线编程',
        ide_home: '在线编程',
        ide_lang: '在线编程',
        ide_examples: '示例作品',
        ide_admin: '在线编程管理',
        Python: 'Python',
        Cpp: 'C++',
        Scratch: 'Scratch',
        ScratchJr: 'ScratchJr',
    });
}
