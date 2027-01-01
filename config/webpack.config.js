const path = require('path');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');

const rootDir = path.resolve(__dirname, '..');
/** 与 FlopsWeb `vite.config` 一致：dev 时把相对 `/api` 转到 Flops，避免仅开 webpack 时 404 */
const devApiProxyTarget =
    process.env.FLOPS_DEV_API_TARGET || process.env.FLOPS_WEB_PROXY_TARGET || 'https://flops.xenotech.studio';
const paperPdfViewerLibWebpack = path.join(
    rootDir,
    'src',
    'flowdoc-editor-core',
    'paperPdfViewerLib.webpack.js',
);

module.exports = {
    entry: {
        bundle: path.resolve(__dirname, '../src/index.js'),
        'cobrowser-chrome': path.resolve(__dirname, '../src/cobrowserChromeEntry.jsx'),
        'aux-workspace': path.resolve(__dirname, '../src/auxWorkspaceEntry.jsx'),
    },
    resolve: {
        modules: [path.join(rootDir, 'node_modules'), 'node_modules'],
        // flowtask-core 内部用无扩展名 import 引用 .jsx 文件（如 UserAvatarDisplay），
        // 默认 extensions 不含 .jsx 会解析失败，补上。
        extensions: ['.js', '.jsx', '.json', '.wasm'],
        alias: {
            '@flops/overlay-events': path.join(rootDir, 'src/flowtask-core/ui/overlay/overlayEvents.js'),
            '@': path.resolve(__dirname, '../src'),
        },
    },
    output: {
        path: path.resolve(__dirname, '../dist'),
        filename: '[name].js',
    },
    module: {
        rules: [
            {
                test: /pdf\.worker\.min\.mjs$/,
                type: 'asset/resource',
            },
            {
                test: /\.(js|jsx)$/,
                exclude: /node_modules/,
                use: {
                    loader: 'babel-loader',
                    options: {
                        presets: [
                            '@babel/preset-env',
                            ['@babel/preset-react', { runtime: 'automatic' }],
                        ],
                    },
                },
            },
            {
                test: /\.css$/,
                oneOf: [
                    // `import cssText from './x.css?raw'`：拿原始文本不注入。git-util-ui-core 的
                    // panel.css 带 body/:root/.app 等全局选择器，宿主要先做选择器限定再注入（scopedCss.js）。
                    { resourceQuery: /raw/, type: 'asset/source' },
                    { use: ['style-loader', 'css-loader'] },
                ],
            },
            {
                test: /\.(png|jpe?g|gif|webp|svg)$/i,
                type: 'asset/resource',
                generator: {
                    filename: 'assets/[name][ext]',
                },
            },
        ],
    },
    plugins: [
        new HtmlWebpackPlugin({
            template: path.resolve(__dirname, '../bridge/cobrowser-home.html'),
            filename: 'cobrowser-home.html',
            inject: false,
        }),
        // beforeResolve 匹配的是 request（如 ./paperPdfViewerLib.js），不是绝对路径；限定 context 避免误伤
        new webpack.NormalModuleReplacementPlugin(/^\.\/paperPdfViewerLib\.js$/, (resolveData) => {
            const ctx = String(resolveData.context || '').replace(/\\/g, '/');
            if (!ctx.includes('flowdoc-editor-core')) return;
            resolveData.request = paperPdfViewerLibWebpack;
        }),
        new HtmlWebpackPlugin({
            template: path.resolve(__dirname, '../public/index.html'),
            chunks: ['bundle'],
        }),
        new HtmlWebpackPlugin({
            template: path.resolve(__dirname, '../public/cobrowser-chrome.html'),
            filename: 'cobrowser-chrome.html',
            chunks: ['cobrowser-chrome'],
        }),
        new HtmlWebpackPlugin({
            template: path.resolve(__dirname, '../public/aux-workspace.html'),
            filename: 'aux-workspace.html',
            chunks: ['aux-workspace'],
        }),
    ],
    devServer: {
        static: path.resolve(__dirname, '../dist'),
        port: 4000,
        ...(process.env.FLOPS_DEV_SERVER_ID && {
            headers: { 'X-Flops-Dev-Server': process.env.FLOPS_DEV_SERVER_ID },
        }),
        hot: true,
        open: false,
        client: {
            overlay: {
                errors: true,
                warnings: false,
                // ResizeObserver loop 是浏览器无害 warning（FlowDoc Yjs / 大段编辑器 reflow 触发），
                // webpack-dev-server 把它当 fatal error 弹全屏 overlay 挡住界面，过滤掉。
                runtimeErrors: (error) => {
                    const msg = error?.message || String(error || "");
                    if (msg.includes("ResizeObserver loop")) return false;
                    return true;
                },
            },
        },
        proxy: [
            {
                context: ['/api/flowdoc/ws'],
                target: devApiProxyTarget,
                changeOrigin: true,
                secure: true,
                ws: true,
            },
            {
                context: ['/api/ws'],
                target: devApiProxyTarget,
                changeOrigin: true,
                secure: true,
                ws: true,
            },
            {
                context: ['/api'],
                target: devApiProxyTarget,
                changeOrigin: true,
                secure: true,
            },
        ],
    },
};
