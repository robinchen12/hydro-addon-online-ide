import { addPage, NamedPage } from '@hydrooj/ui-default';

// 在线编程相关页面：交互逻辑全部由模板内联脚本处理，这里只注册页面名称，
// 便于 Hydro 前端框架做路由与 Pjax 处理。
addPage(new NamedPage('ide_home', () => {
    // 由 templates/ide_home.html 中的脚本负责初始化
}));

addPage(new NamedPage('ide_lang', () => {
    // 由 templates/ide_lang.html 中的脚本负责初始化
}));

addPage(new NamedPage('ide_examples', () => {
    // 由 templates/ide_examples.html 中的脚本负责初始化
}));