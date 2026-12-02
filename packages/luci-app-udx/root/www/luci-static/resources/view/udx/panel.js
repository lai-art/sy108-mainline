'use strict';
'require view';
'require udx';
'require udx.network as networkUI';

/* 独立的「网络面板」页：只嵌 FlowLoss iframe。
 * 按用户要求从「移动网络」的第五个 tab 拎出来，挂到 SY108 下做一级菜单。
 * 这里不拉状态、不轮询：面板自带测速引擎，与本机 udx-speedtest 无关，
 * burnPanel() 的 onSpeed() 本来也是空操作。
 */

return view.extend({
    load : function() {
        return Promise.resolve();
    },

    render : function() {
        udx.injectStyles();
        var burn = networkUI.burnPanel();
        return E('div', {class : 'udx-page udx-network-panel'}, [ burn.node ]);
    },

    handleSaveApply : null,
    handleSave : null,
    handleReset : null
});
