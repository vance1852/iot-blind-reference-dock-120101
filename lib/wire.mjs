// 现场线路约定：换行分隔 JSON，分片边界没有消息含义（见 fixtures/wire.json）。
// 这里提供字节流的编解码，以及只用回环地址的 TCP 客户端/服务器，
// 让设备交互在本机真实经过网络栈，而不是函数直调。
import { connect, createServer } from 'node:net';

export function encodeFrame(record) {
  return Buffer.from(JSON.stringify(record) + '\n', 'utf8');
}

// 把一条记录按 size 列表切成任意十六进制分片，供测试与模拟器复现现场碎片。
export function shard(record, sizes) {
  const bytes = encodeFrame(record);
  const out = [];
  let offset = 0;
  for (const size of sizes) {
    out.push(bytes.subarray(offset, offset + size).toString('hex'));
    offset += size;
  }
  if (offset < bytes.length) out.push(bytes.subarray(offset).toString('hex'));
  return out;
}

// 累积字节流，按换行切出完整 JSON 记录；半条留在缓冲区等下一包。
export function createDecoder(onRecord) {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      let nl;
      while ((nl = buffer.indexOf(0x0a)) !== -1) {
        const line = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        if (line.length) onRecord(JSON.parse(line.toString('utf8')));
      }
    },
    flush() {
      if (buffer.length) throw new Error('连接结束时仍有不完整帧');
    },
  };
}

// 回环服务器：每收到一帧调用 onFrame，并把其返回值作为确认帧发回客户端。
// onFrame 不返回内容时不发确认。
export function startRelay(onFrame) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      const decoder = createDecoder((record) => {
        const ack = onFrame ? onFrame(record) : null;
        if (ack) socket.write(encodeFrame(ack));
      });
      socket.on('data', (chunk) => decoder.push(chunk));
      socket.on('end', () => {
        try {
          decoder.flush();
        } catch (err) {
          socket.destroy(err);
        }
      });
    });
    server.on('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve(server));
  });
}

// 回环客户端：send 计入在途帧，收到确认后销账；drain 等待全部在途帧处理完毕。
export function openClient(port, onAck) {
  const socket = connect({ host: '127.0.0.1', port });
  let inflight = 0;
  const waiters = [];
  const decoder = createDecoder((record) => {
    inflight -= 1;
    onAck?.(record);
    while (inflight === 0 && waiters.length) waiters.shift()();
  });
  socket.on('data', (chunk) => decoder.push(chunk));
  return {
    socket,
    send(record) {
      inflight += 1;
      socket.write(encodeFrame(record));
    },
    drain() {
      if (inflight === 0) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },
    end: () =>
      new Promise((resolve, reject) => {
        socket.on('end', () => {
          try {
            decoder.flush();
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        socket.end();
      }),
  };
}
