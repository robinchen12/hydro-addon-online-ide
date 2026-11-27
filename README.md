# 在线编程

> online-ide 2.4.10 · HydroOJ 插件

在线编程：Python（Skulpt + turtle 可视化）/ C++ / Scratch / ScratchJr 四种语言，每种语言一个独立页面，首页与导航均有入口，作品统一存服务器。代码区字号可调（A- / A+）。

## 演示视频

> [观看中文配音介绍视频](https://github.com/robinchen12/hydro-addon-online-ide/releases/tag/video)（1280×720，约 1 分钟）

## 功能

- Python（Skulpt + turtle 可视化）/ C++ / Scratch / ScratchJr 四种语言，每种语言一个独立页面，首页与导航均有入口，作品统一存服务器
- 代码区字号可调（A- / A+）

## 路由

`/ide`、`/ide/:language`、`/ide/showcase`、`/ide/examples`、`/ide/execute`、`/ide/projects`、`/ide/project/*`、**`/ide/admin*`（仅超管）**、`/scratch/*`、`/scratch_slt/:pid`

## 安装

```bash
# 1. 放进 Hydro 的 addons 目录
git clone https://github.com/robinchen12/hydro-addon-online-ide.git /root/.hydro/addons/online-ide

# 2. 登记到 /root/.hydro/addon.json 的 addons 数组
#    形如 "/root/.hydro/addons/online-ide"

# 3. 重启
pm2 restart hydrooj
```

## 配置

安装后在「控制面板 → 系统设置」中搜索 `online-ide` 对应的配置项。部分插件需要先安装同站点的其他插件（如宠物/课程依赖硬币系统），请按「功能」一节说明准备。

## 兼容

- HydroOJ 5.x Community
- Node.js 18+

## License

MIT，详见 [LICENSE](./LICENSE)
