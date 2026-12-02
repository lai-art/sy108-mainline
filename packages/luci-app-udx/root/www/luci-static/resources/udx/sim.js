'use strict';
'require baseclass';
'require udx';

/* SIM 功能构件（无 view 壳）。从 view/udx/sim.js 搬来：
 * 识别结果表、读卡异常空态、最近活动、重新识别操作。
 * 全局 banner（读卡中/缺卡/快照过期）由数据看板 paintBanner() 统一负责，
 * 本模块只管数据与局部空态，避免两张 banner 互相覆盖。
 */

/* 只显示真实变化；心跳已停用（用户 2026-12-02：列表全是心跳没有信息量），
   这里不再放 beat，历史心跳记录也不会显示。 */
var IDENTITY_KEYS = {sim : 1, slot : 1, operator : 1, error : 1, ipv4 : 1};

function build() {
    var events = [];

        /* ---- 2. recent identity events ---- */
        var recordList = udx.list([
            [
                _('Time'),
                function(r) {
                    return r.time;
                }
            ],
            [
                _('What happened'),
                function(r) {
                    return r.text;
                }
            ]
        ], function(r) {
            return r.key + ':' + r.text + ':' + r.time;
        }, false);
        var noRecords = E('div', {class : 'udx-empty'},
                          _('还没有读卡记录。换卡、切换卡槽或运营商变化会记在这里。'));
        /* 说明改成后端口径：cron 每分钟采样，页面没开时也在记录 */
        var records = udx.panel(_('最近读卡记录'),
                                _('后台每分钟记录，未打开本页时也在收集'));

        /* ---- 3. the only action ---- */
        var actions = udx.panel(_('重新读取卡信息'));
        actions.body.appendChild(
            E('div', {class : 'udx-note', style : 'opacity:1;margin-bottom:8px'},
              _('插卡或换卡后，模组不一定会刷新卡信息。此操作重新读取卡信息，不会断开数据连接；它不能强制重新附着网络。如果卡仍无法识别，请重新插拔或重启设备。')));
        /* 后端没有 modem re-attach / CFUN 循环的入口，不能做真正的「重新识别」。
           用已有的 udx.cellular.refresh 重新读卡：按钮可用，且文案说清边界。 */
        var reidentify = udx.button(_('重新读取'), function() {
            return udx.execute('refresh', {});
        });
        actions.foot.hidden = false;
        actions.foot.appendChild(reidentify);

        /* 识别字段（卡状态/ICCID/IMSI/运营商…）已由数据看板信号环面板直接渲染，
           这里不再维护第二份表格，只负责事件列表。 */
        function update(d, allEvents) {
            events = (allEvents || udx.accumulateEvents(d)).filter(function(e) {
                return !!IDENTITY_KEYS[e.key];
            });
            recordList.update(events);
            noRecords.hidden = events.length > 0;
        }

    records.body.appendChild(noRecords);
    records.body.appendChild(recordList.node);

    return {
        records : records,
        actions : actions,
        update : update
    };
}

return baseclass.extend({
    build : build
});
