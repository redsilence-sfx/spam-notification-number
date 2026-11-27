# WhatsApp Ghost Event Notification (MEX Protocol)

Dokumentasi teknis dan implementasi kode untuk memicu notifikasi kalender/event WhatsApp secara langsung ke perangkat target (baik nomor pribadi maupun grup) menggunakan protokol **WhatsApp MEX (Meta GraphQL Execution)** dan **Baileys**.

---

## 📌 Gambaran Umum (Overview)

Trik ini memanfaatkan fitur WhatsApp Event yang berjalan di atas protokol GraphQL internal Meta (MEX). Ketika sebuah event dibuat dan seorang user di-invite ke dalam event tersebut, sistem WhatsApp akan memunculkan **push notification** dan entri kalender di perangkat target.

Dengan menghapus event segera setelah target di-invite, sistem tidak meninggalkan gelembung pesan (*chat bubble*) atau jejak di ruang obrolan biasa.

```mermaid
sequenceDiagram
    autonumber
    actor Bot as Bot Sender (Baileys)
    participant WA as WhatsApp Server (MEX/GraphQL)
    actor Target as Target Device (LID/PN)

    Bot->>WA: 1. CreateEvent di Host Group (@g.us)
    WA-->>Bot: Return event_id
    Bot->>WA: 2. AddEventInvitations (Target LID)
    WA->>Target: 3. Push Notification / Calendar Alert
    Bot->>WA: 4. DeleteEvent (event_id)
    WA-->>Bot: Event terhapus bersih (Tanpa jejak chat)
```

---

## ⚙️ Cara Kerja Protokol (Mechanisms)

1. **Host Group Anchor**:
   Event WhatsApp harus terikat pada container grup (`@g.us`). Bot membutuhkan setidaknya 1 grup tempat bot bergabung sebagai wadah inisiasi event.
2. **LID Resolution**:
   Meta GraphQL MEX membutuhkan identitas **LID (Linked Identity / JID `@lid`)** untuk meng-invite user ke dalam event. Nomor telepon (`@s.whatsapp.net`) harus di-resolve ke LID terlebih dahulu.
3. **MEX Query ID Execution**:
   Query dikirim melalui IQ stanza dengan namespace `w:mex` dan query persist ID internal WhatsApp:
   - `CreateEvent`: `27122934507384369`
   - `AddEventInvitations`: `28162575909992756`
   - `DeleteEvent`: `24671535952543811`

---

## 📁 Implementasi Kode (Full Source Code)

Simpan kode berikut sebagai `eventMessage.js` di proyek Anda:

```javascript
/**
 * eventMessage.js
 * WhatsApp Ghost Event Notification Engine via Native MEX Protocol
 * 
 * Developer: redsilence
 * Telegram: https://t.me/rdsimmune
 */

import crypto from "crypto";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Persist Query IDs untuk WhatsApp MEX Engine
const QUERY_IDS = {
    CREATE_EVENT: "27122934507384369",
    INVITE_EVENT: "28162575909992756",
    DELETE_EVENT: "24671535952543811"
};

/**
 * Konversi nomor telepon (PN) menjadi WhatsApp LID (@lid)
 * @param {object} conn Instance Baileys WASocket
 * @param {string} jid JID target (contoh: 6281234567890@s.whatsapp.net)
 */
export async function toLid(conn, jid) {
    if (jid.endsWith('@lid') || jid.endsWith('@g.us')) return jid;
    const pn = jid.includes('@') ? jid : `${jid.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
    try {
        const lid = await conn.signalRepository?.lidMapping?.getLIDForPN?.(pn);
        if (lid) return lid;
    } catch {}
    try {
        const [res] = (await conn.onWhatsApp?.(pn)) || [];
        if (res?.lid) return res.lid;
    } catch {}
    return pn;
}

/**
 * Ekstraksi Event ID dari response GraphQL
 */
function extractEventId(res) {
    if (!res || !res.data) return null;
    const data = res.data;
    if (data.id) return String(data.id);
    for (const key of Object.keys(data)) {
        if (data[key] && typeof data[key] === 'object') {
            if (data[key].id) return String(data[key].id);
            if (data[key].event_id) return String(data[key].event_id);
            for (const subKey of Object.keys(data[key])) {
                if (data[key][subKey] && data[key][subKey].id) return String(data[key][subKey].id);
            }
        }
    }
    return null;
}

/**
 * Eksekusi Query MEX IQ melalui Baileys socket
 */
async function executeMex(sock, queryId, variables, operationName, isRaw = false) {
    const msgId = (sock.generateMessageTag 
        ? sock.generateMessageTag() 
        : `EVT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`);

    const payload = isRaw 
        ? { variables } 
        : (variables && (variables.input || variables.data)) 
            ? { variables } 
            : { variables: { input: variables } };

    const node = {
        tag: 'iq',
        attrs: {
            id: msgId,
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'w:mex'
        },
        content: [
            {
                tag: 'query',
                attrs: {
                    query_id: queryId
                },
                content: Buffer.from(JSON.stringify(payload), 'utf-8')
            }
        ]
    };

    try {
        const res = await sock.query(node, 10000);
        if (res?.content && Array.isArray(res.content)) {
            for (const child of res.content) {
                if (child.tag === 'result' && child.content) {
                    return JSON.parse(child.content.toString());
                }
            }
        }
        return res;
    } catch (err) {
        throw new Error(`[MEX ${operationName}] ${err?.message || err}`);
    }
}

/**
 * Eksekusi satu siklus Create -> Invite -> Delete
 */
async function triggerNativeEvent(sock, targetLid, eventName, targetRaw) {
    const now = Math.floor(Date.now() / 1000);
    const startTime = now + 3600;
    const endTime = now + 7200;
    const reminderTime = now + 3000;

    // 1. Host Group Anchor
    let hostGroupJid = null;
    if (targetRaw && targetRaw.endsWith('@g.us')) {
        hostGroupJid = targetRaw;
    } else {
        const groups = await sock.groupFetchAllParticipating();
        const gids = Object.keys(groups || {});
        if (gids.length > 0) {
            hostGroupJid = gids[0];
        }
    }

    if (!hostGroupJid) {
        throw new Error("Bot sender harus bergabung minimal di 1 grup (@g.us) sebagai host event!");
    }

    // 2. Create Event
    let eventId = null;
    const createPayloads = [
        { isRaw: false, vars: { group_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } },
        { isRaw: true,  vars: { group_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } },
        { isRaw: false, vars: { chat_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } }
    ];

    for (const c of createPayloads) {
        try {
            const res = await executeMex(sock, QUERY_IDS.CREATE_EVENT, c.vars, "CreateEvent", c.isRaw);
            eventId = extractEventId(res);
            if (eventId) break;
        } catch {}
        await delay(300);
    }

    if (!eventId) {
        throw new Error(`Gagal membuat event di host group ${hostGroupJid}`);
    }

    // 3. Invite Target
    if (!targetRaw?.endsWith('@g.us')) {
        const invitePayloads = [
            { isRaw: false, vars: { event_id: eventId, invitee_lid: targetLid } },
            { isRaw: true,  vars: { event_id: eventId, invitee_lid: targetLid } },
            { isRaw: false, vars: { event_id: eventId, newly_added_lids: [targetLid] } }
        ];

        for (const c of invitePayloads) {
            try {
                const res = await executeMex(sock, QUERY_IDS.INVITE_EVENT, c.vars, "AddEventInvitations", c.isRaw);
                if (res?.data && !res?.errors) break;
            } catch {}
            await delay(300);
        }
    }

    await delay(400);

    // 4. Delete Event (Bersihkan jejak)
    const deletePayloads = [
        { isRaw: false, vars: { event_id: eventId } },
        { isRaw: true,  vars: { event_id: eventId } },
        { isRaw: false, vars: { event_id: eventId, group_jid: hostGroupJid } }
    ];

    for (const c of deletePayloads) {
        try {
            const res = await executeMex(sock, QUERY_IDS.DELETE_EVENT, c.vars, "DeleteEvent", c.isRaw);
            if (res?.data && !res?.errors) break;
        } catch {}
        await delay(200);
    }

    return true;
}

/**
 * Public Function: Mengirim notifikasi event ke target JID
 * @param {object} sock Baileys WASocket
 * @param {string} target JID tujuan (nomor HP atau grup)
 * @param {string} eventName Judul event yang akan tampil di notifikasi
 * @param {number} count Jumlah perulangan pengiriman
 */
export async function sendEventNotif(sock, target, eventName = 'New Event', count = 1) {
    const totalCount = Math.max(1, parseInt(count) || 1);
    const targetLid = await toLid(sock, target);

    let sent = 0;
    for (let i = 0; i < totalCount; i++) {
        try {
            await triggerNativeEvent(sock, targetLid, eventName, target);
            sent++;
        } catch (e) {
            console.error(`[Event] Gagal cycle #${i + 1}:`, e.message);
        }

        if (i < totalCount - 1) {
            await delay(1000);
        }
    }

    return {
        success: sent > 0,
        sentCount: sent,
        target,
        eventName
    };
}

export default {
    sendEventNotif,
    toLid
};
```

---

## 🚀 Contoh Penggunaan (Usage Example)

### Contoh di Handler Command Baileys:

```javascript
import { sendEventNotif } from './eventMessage.js';

// Penggunaan di command bot
async function handleEventCommand(sock, senderJid, args) {
    const target = args[0]; // contoh: "6289512345678@s.whatsapp.net"
    const title = args.slice(1).join(" ") || "Pemberitahuan Penting";

    console.log(`Mengirim notifikasi event ke ${target}...`);
    const result = await sendEventNotif(sock, target, title, 1);

    if (result.success) {
        console.log(`Notifikasi event berhasil dikirim ke ${target}`);
    } else {
        console.log(`Gagal mengirim notifikasi event`);
    }
}
```

---

## ⚠️ Catatan Teknis & Batasan (Technical Notes)

1. **Persyaratan Host Group**:
   Nomor bot sender **wajib berada di minimal 1 grup aktif**. Hal ini karena arsitektur event WhatsApp hanya dapat dibuat di dalam sebuah grup.
2. **Kebutuhan Otorisasi GraphQL Meta**:
   Pada beberapa versi WhatsApp terbaru, query `CreateEvent` memerlukan `xwa2_ent_generate_access_tokens` yang ditandatangani dengan Noise key sesi pengguna. Jika server mengembalikan `400 Bad Request`, gunakan sesi web/multi-device yang sudah ter-sinkronisasi penuh.
3. **Format LID**:
   Mengirim undangan langsung menggunakan nomor biasa (`@s.whatsapp.net`) tanpa resolusi LID sering kali ditolak oleh server WhatsApp. Fungsi `toLid()` wajib dijalankan terlebih dahulu.

---

## 👤 Credits & Author

- **Developer**: redsilence
- **Telegram**: [@rdsimmune](https://t.me/rdsimmune)

