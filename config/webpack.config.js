const path = require('path');
const HtmlWebpackPlugin = require('html-webpack-plugin');

const paperPdfViewerLib = path.resolve(
    __dirname,
    '../src/flowdoc-editor-core/paperPdfViewerLib.js',
);
const paperPdfViewerLibWebpack = path.resolve(
    __dirname,
    '../src/flowdoc-editor-core/paperPdfViewerLib.webpack.js',
);

module.exports = {
    entry: path.resolve(__dirname, '../src/index.js'),
    resolve: {
        alias: {
            '@': path.resolve(__dirname, '../src'),
            [paperPdfViewerLib]: paperPdfViewerLibWebpack,
        },
    },
    output: {
        path: path.resolve(__dirname, '../dist'),
        filename: 'bundle.js',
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
                        presets: ['@babel/preset-env', '@babel/preset-react'],
                    },
                },
            },
            {
                test: /\.css$/,
                use: ['style-loader', 'css-loader'],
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
            template: path.resolve(__dirname, '../public/index.html'),
        }),
    ],
    devServer: {
        static: path.resolve(__dirname, '../dist'),
        port: 4000,
        hot: true,
        open: false,
    },
};
