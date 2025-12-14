import initEpoxy, { EpoxyClient, EpoxyClientOptions } from './lib/epoxy.js';

let client;
let ready = false;

async function init(url) {
    if (!ready) {
        await initEpoxy();
        ready = true;
        self.Request = new Proxy(self.Request, {
            construct(target, [input, init]) {
                return new target(input || "about:blank", init);
            },
        });
    }
    const opts = new EpoxyClientOptions();
    opts.wisp_v2 = false;
    opts.udp_extension_required = false;
    client = new EpoxyClient(url, opts);
}

class Buf {
    constructor(data) {
        if (data instanceof Uint8Array) {
            this.data = data;
        } else if (Array.isArray(data)) {
            this.data = Uint8Array.from(data);
        } else {
            this.data = new Uint8Array(0);
        }
    }

    add(buf) {
        const arr = new Uint8Array(this.data.length + buf.data.length);
        arr.set(this.data);
        arr.set(buf.data, this.data.length);
        this.data = arr;
    }

    writeVarInt(n) {
        const bytes = [];
        while (n > 127) {
            bytes.push((n & 127) | 128);
            n >>>= 7;
        }
        bytes.push(n);
        this.add(new Buf(bytes));
    }

    writeString(s) {
        const bytes = new TextEncoder().encode(s);
        this.writeVarInt(bytes.length);
        this.add(new Buf(bytes));
    }

    writeShort(n) {
        this.add(new Buf([n >> 8, n & 0xff]));
    }

    writeLong(n) {
        for (let i = 0; i < 8; i++) {
            this.add(new Buf([n & 0xff]));
            n = Math.floor(n / 256);
        }
    }

    readVarInt() {
        let i = 0, result = 0, shift = 0, byte;
        do {
            byte = this.data[i++];
            result |= (byte & 127) << shift;
            shift += 7;
        } while (byte >= 128);
        this.data = this.data.subarray(i);
        return result;
    }

    readString() {
        const len = this.readVarInt();
        const str = new TextDecoder().decode(this.data.subarray(0, len));
        this.data = this.data.subarray(len);
        return str;
    }

    get length() {
        return this.data.length;
    }
}

async function readPacket(reader) {
    let buf = new Uint8Array(0);
    while (true) {
        const { done, value } = await reader.read();
        if (done && buf.length === 0) throw "closed";
        
        if (value) {
            const newBuf = new Uint8Array(buf.length + value.length);
            newBuf.set(buf);
            newBuf.set(value, buf.length);
            buf = newBuf;
        }

        try {
            const tmp = new Buf(buf.slice());
            const len = tmp.readVarInt();
            const hdrLen = buf.length - tmp.data.length;
            
            while (buf.length < hdrLen + len) {
                const { done, value } = await reader.read();
                if (done) throw "incomplete";
                const newBuf = new Uint8Array(buf.length + value.length);
                newBuf.set(buf);
                newBuf.set(value, buf.length);
                buf = newBuf;
            }
            
            return new Buf(buf.slice(hdrLen, hdrLen + len));
        } catch (e) {
            if (done) throw "bad packet";
            continue;
        }
    }
}

async function doQuery(wispUrl, addr) {
    await init(wispUrl);

    let [host, port] = addr.includes(':') ? addr.split(':') : [addr, '25565'];
    
    try {
        const dns = await fetch(
            `https://cloudflare-dns.com/dns-query?name=_minecraft._tcp.${host}&type=SRV`,
            { headers: { Accept: 'application/dns-json' } }
        );
        const res = await dns.json();
        if (res.Answer?.length) {
            const data = res.Answer[0].data.split(' ');
            port = data[2];
            host = data[3];
        }
    } catch (e) {}
    
    const stream = await client.connect_tcp(`${host}:${port}`);
    const reader = stream.read.getReader();
    const writer = stream.write.getWriter();
    
    const handshake = new Buf(new Uint8Array(0));
    handshake.writeVarInt(0x00);
    handshake.writeVarInt(47);
    handshake.writeString(host);
    handshake.writeShort(parseInt(port));
    handshake.writeVarInt(1);

    const p1 = new Buf(new Uint8Array(0));
    p1.writeVarInt(handshake.length);
    p1.add(handshake);
    await writer.write(p1.data);

    const status = new Buf(new Uint8Array(0));
    status.writeVarInt(0x00);
    const p2 = new Buf(new Uint8Array(0));
    p2.writeVarInt(status.length);
    p2.add(status);
    await writer.write(p2.data);

    const ping = new Buf(new Uint8Array(0));
    ping.writeVarInt(0x01);
    ping.writeLong(Date.now());
    const p3 = new Buf(new Uint8Array(0));
    p3.writeVarInt(ping.length);
    p3.add(ping);
    await writer.write(p3.data);

    const response = await readPacket(reader);
    const id = response.readVarInt();
    if (id !== 0x00) throw "bad response";

    const json = response.readString();
    const data = JSON.parse(json);

    try {
        await readPacket(reader);
    } catch (e) {}
    
    reader.releaseLock();
    writer.releaseLock();
    
    return data;
}

window.query = async function() {
    const wisp = document.getElementById('wisp').value;
    const server = document.getElementById('server').value;
    
    document.getElementById('loading').style.display = 'block';
    document.getElementById('result').style.display = 'none';
    document.getElementById('error').style.display = 'none';
    
    try {
        const data = await doQuery(wisp, server);
        document.getElementById('data').textContent = JSON.stringify(data, null, 2);
        document.getElementById('result').style.display = 'block';
    } catch (err) {
        document.getElementById('errMsg').textContent = err;
        document.getElementById('error').style.display = 'block';
    } finally {
        document.getElementById('loading').style.display = 'none';
    }
};