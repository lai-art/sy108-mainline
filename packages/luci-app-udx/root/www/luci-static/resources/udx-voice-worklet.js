/* UDX 语音媒体 AudioWorklet 处理器（第二批媒体流）。
 * 由 udx-voice-media.js 经 audioWorklet.addModule 加载，注册两个处理器：
 *   - udx-voice-play：播放。主线程 port.postMessage 送 Int16 PCM 块，
 *     处理器入队后按输出块转 float 消费；队列满丢最旧（实时流不等）。
 *   - udx-voice-cap：采集。input 转 Int16 后 postMessage 回主线程
 *     （transfer 所有权），主线程加密后经 ws 上行。
 * 音量增益不在此处：主线程用 GainNode（speaker/mic 滑条实时可调）。
 * 仅 secure context（HTTPS）下 AudioWorklet 可用。 */

class UdxVoicePlay extends AudioWorkletProcessor {
	constructor() {
		super();
		this.queue = [];
		this.cap = 16; /* 最多缓冲 16 块（约 37ms@128帧块） */
		this.port.onmessage = (e) => {
			if (e.data instanceof ArrayBuffer)
				this.queue.push(new Int16Array(e.data));
			if (this.queue.length > this.cap)
				this.queue.splice(0, this.queue.length - this.cap);
		};
	}

	process(inputs, outputs) {
		const out = outputs[0][0];
		if (!out)
			return true;
		let idx = 0;
		while (idx < out.length) {
			const q = this.queue[0];
			if (!q || !q.length) {
				if (q)
					this.queue.shift();
				break;
			}
			const n = Math.min(out.length - idx, q.length);
			for (let i = 0; i < n; i++)
				out[idx++] = q[i] / 32768;
			if (n === q.length)
				this.queue.shift();
			else
				this.queue[0] = q.subarray(n);
		}
		for (; idx < out.length; idx++)
			out[idx] = 0; /* 不足补静音，防咔哒 */
		return true;
	}
}

class UdxVoiceCap extends AudioWorkletProcessor {
	constructor() {
		super();
		this.cap = 0;
	}

	process(inputs) {
		const ch = inputs[0] && inputs[0][0];
		if (ch && ch.length) {
			const pcm = new Int16Array(ch.length);
			for (let i = 0; i < ch.length; i++) {
				let v = Math.max(-1, Math.min(1, ch[i]));
				pcm[i] = v < 0 ? v * 32768 : v * 32767;
			}
			this.port.postMessage(pcm.buffer, [pcm.buffer]);
		}
		return true;
	}
}

registerProcessor('udx-voice-play', UdxVoicePlay);
registerProcessor('udx-voice-cap', UdxVoiceCap);
