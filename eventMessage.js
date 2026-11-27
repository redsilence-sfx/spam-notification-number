/**
 * eventMessage.js
 * 
 * WhatsApp Ghost Event Notification Engine
 * Powered by WhatsApp MEX (Meta GraphQL Execution) Protocol & Baileys
 * 
 * Developer: redsilence
 * Telegram: https://t.me/rdsimmune
 * 
 * Trick Flow:
 * 1. Resolve target PN -> LID
 * 2. Anchor Host Group (@g.us)
 * 3. CreateEvent (Query ID: 27122934507384369)
 * 4. AddEventInvitations (Query ID: 28162575909992756) -> Triggers push notification / calendar alert
 * 5. DeleteEvent (Query ID: 24671535952543811) -> Cleans event immediately without leaving chat bubbles
 */

import crypto from "crypto";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Persist Query IDs untuk WhatsApp MEX Engine
export const QUERY_IDS = {
    CREATE_EVENT: "27122934507384369",
    INVITE_EVENT: "28162575909992756",
    DELETE_EVENT: "24671535952543811"
};

/**
 * Konversi nomor telepon (PN) menjadi WhatsApp LID (@lid)
 * @param {object} conn Instance Baileys WASocket
 * @param {string} jid JID target (contoh: 6281234567890@s.whatsapp.net atau 6281234567890)
 * @returns {Promise<string>}
 */
export async function toLid(conn, jid) {
    if (!jid) return jid;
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
 * Ekstraksi Event ID dari response GraphQL Meta
 * @param {object} res Response data dari executeMex
 * @returns {string|null}
 */
export function extractEventId(res) {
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
 * @param {object} sock Baileys WASocket
 * @param {string} queryId Meta Persist Query ID
 * @param {object} variables Variabel GraphQL
 * @param {string} operationName Nama operasi untuk log
 * @param {boolean} isRaw Apakah payload dibungkus 'input' atau raw
 */
export async function executeMex(sock, queryId, variables, operationName = 'Query', isRaw = false) {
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
 * Eksekusi satu siklus: Create -> Invite -> Delete Event
 * @param {object} sock Baileys WASocket
 * @param {string} targetLid LID dari target pengguna
 * @param {string} eventName Judul event notifikasi
 * @param {string} targetRaw JID asli yang dimasukkan
 */
async function triggerNativeEvent(sock, targetLid, eventName, targetRaw) {
    const now = Math.floor(Date.now() / 1000);
    const startTime = now + 3600;
    const endTime = now + 7200;
    const reminderTime = now + 3000;

    // 1. Resolve Host Group Anchor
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
        throw new Error("Bot sender harus berada di minimal 1 grup (@g.us) untuk wadah pembuatan event!");
    }

    // 2. Create Event di Host Group
    let eventId = null;
    const createPayloads = [
        { isRaw: false, vars: { group_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } },
        { isRaw: true,  vars: { group_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } },
        { isRaw: false, vars: { chat_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } },
        { isRaw: true,  vars: { chat_jid: hostGroupJid, name: eventName, description: "Event Notification", start_ts_sec: startTime, end_ts_sec: endTime, reminder_ts_sec: reminderTime } }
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
        throw new Error(`Gagal membuat event di host group ${hostGroupJid}. Periksa izin socket.`);
    }

    // 3. Invite Target (AddEventInvitations)
    if (!targetRaw?.endsWith('@g.us')) {
        const invitePayloads = [
            { isRaw: false, vars: { event_id: eventId, invitee_lid: targetLid } },
            { isRaw: true,  vars: { event_id: eventId, invitee_lid: targetLid } },
            { isRaw: false, vars: { event_id: eventId, newly_added_lids: [targetLid] } },
            { isRaw: true,  vars: { event_id: eventId, newly_added_lids: [targetLid] } },
            { isRaw: false, vars: { event_id: eventId, lids: [targetLid] } }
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

    // 4. Delete Event (Bersihkan Jejak)
    const deletePayloads = [
        { isRaw: false, vars: { event_id: eventId } },
        { isRaw: true,  vars: { event_id: eventId } },
        { isRaw: false, vars: { event_id: eventId, group_jid: hostGroupJid } },
        { isRaw: true,  vars: { event_id: eventId, group_jid: hostGroupJid } }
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
 * @param {string} eventName Judul event yang akan tampil di notifikasi target
 * @param {number} count Jumlah pengiriman
 * @returns {Promise<{success: boolean, sentCount: number, target: string, eventName: string}>}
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
    toLid,
    extractEventId,
    executeMex,
    QUERY_IDS
};
