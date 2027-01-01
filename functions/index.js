const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getStorage } = require("firebase-admin/storage");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");

initializeApp();
const db = getFirestore(); //Firestore
const bucket = getStorage().bucket(); //Storage

// シークレット定義（デプロイ時に firebase functions:secrets:set で登録）
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const ELEVENLABS_API_KEY = defineSecret("ELEVENLABS_API_KEY");

// 1人が1日（日本時間）に生成できる回数
const DAILY_LIMIT = 5;

// 1人が保存しておける曲数
const GUEST_MAX_SONGS = 10;
const MEMBER_MAX_SONGS = 50;

// 曲の長さ（ミリ秒）。Googleでログインした人だけ1分まで作れる
const MIN_LENGTH_MS = 10000;
const GUEST_MAX_LENGTH_MS = 20000;
const MEMBER_MAX_LENGTH_MS = 60000;

/**
 * Claude（vision）に写真を渡し、写真の雰囲気に合った音楽生成用の情報を作る。
 * 曲名・雰囲気の説明・ElevenLabs用プロンプト・インスト判定をJSONで受け取る。
 * @param {string} base64 - 画像のbase64データ（プレフィックスなし）
 * @param {string} mediaType - 画像のMIMEタイプ（例: "image/jpeg"）
 * @param {string} apiKey - Anthropic APIキー
 * @returns {Promise<{title: string, reading: string, prompt: string, instrumental: boolean}>}
 *   Claudeが生成した音楽メタ情報
 * @throws {HttpsError} Claude APIエラー、またはJSON解析に失敗した場合
 */
async function generateMusicPrompt(base64, mediaType, apiKey) {
    const instruction =
        "You are a music director who translates the atmosphere of an image " +
        "into a prompt for a text-to-music AI (ElevenLabs Music). " +
        "The image can be anything: a landscape, a pet, a person, an illustration, or a screenshot of a website. " +
        "Respond with ONLY a JSON object, no markdown, no preamble. Keys: " +
        '"title" (a short, evocative song title that fits the mood — Japanese or English, whichever suits the photo better. If Japanese, max 10 characters; if English, max 20 characters), ' +
        '"reading" (a short Japanese sentence describing the mood, for the user to read), ' +
        '"prompt" (an English comma-separated music prompt: genre, instruments, tempo in BPM, ' +
        "key/chord feel, and mood — suitable for ElevenLabs Music, under 600 characters. " +
        "Never include names of real people, artists, bands, songs, albums or labels, or any lyrics, even if they appear in the image), " +
        '"instrumental" (boolean: true if the scene calls for instrumental-only). ' +
        "Base every choice on concrete visual evidence: color, light, composition, subject, emotion, " +
        "and, where relevant, time of day or the tone of the design and text.";

    const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
            model: "claude-sonnet-5-6",
            max_tokens: 16000, // 思考トークンも含む上限。小さいとJSONが途中で切れる
            output_config: { effort: "low" }, // 思考は無効化できないため、短く抑える
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
                        { type: "text", text: instruction },
                    ],
                },
            ],
        }),
    });

    if (!res.ok) {
        const detail = await res.text();
        throw new HttpsError("internal", `Claude API error ${res.status}: ${detail.slice(0, 200)}`);
    }

    const data = await res.json();
    const text = (data.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");

    const clean = text.replace(/```json|```/g, "").trim();
    let parsed;
    try {
        parsed = JSON.parse(clean);
    } catch {
        const s = clean.indexOf("{");
        const e = clean.lastIndexOf("}");
        if (s !== -1 && e !== -1) parsed = JSON.parse(clean.slice(s, e + 1));
        else throw new HttpsError("internal", "音楽プロンプトの解析に失敗しました。");
    }
    return parsed; // { reading, prompt, instrumental }
}

/**
 * ElevenLabs Music APIにプロンプトを渡し、音楽を生成して音声バイナリを得る。
 * @param {string} prompt - 音楽生成用の英語プロンプト
 * @param {boolean} instrumental - true ならインストゥルメンタルのみで生成
 * @param {number} lengthMs - 曲の長さ（ミリ秒）
 * @param {string} apiKey - ElevenLabs APIキー
 * @returns {Promise<{buffer: Buffer, songId: (string|null)}>}
 *   生成された音声データと、ElevenLabs側の曲ID
 * @throws {HttpsError} ElevenLabs APIエラーの場合
 */
async function generateMusic(prompt, instrumental, lengthMs, apiKey) {
    const res = await fetch("https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "xi-api-key": apiKey,
        },
        body: JSON.stringify({
            prompt: prompt,
            music_length_ms: lengthMs,
            force_instrumental: instrumental === true,
            model_id: "music_v1",
        }),
    });

    if (!res.ok) {
        const detail = await res.text();
        throw new HttpsError("internal", `ElevenLabs API error ${res.status}: ${detail.slice(0, 200)}`);
    }

    const songId = res.headers.get("song-id") || null;
    const arrayBuffer = await res.arrayBuffer(); // 音声バイナリが直接返る
    return { buffer: Buffer.from(arrayBuffer), songId };
}

/**
 * 音声バイナリをFirebase Storageに保存し、再生用の公開URLを返す。
 * ダウンロードトークンを付与して保存するため、署名URLなしで再生できる。
 * @param {Buffer} buffer - 保存する音声データ
 * @param {(string|null)} uid - 保存先を分けるためのユーザーID（未ログインなら "anon"）
 * @returns {Promise<{url: string, path: string}>}
 *   再生用の公開URLと、Storage上の保存パス
 */
async function saveToStorage(buffer, uid) {
    const id = crypto.randomUUID();
    const path = `bgm/${uid || "anon"}/${id}.mp3`;
    const file = bucket.file(path);

    // ダウンロードトークン付きで保存（署名URL不要で公開再生できる）
    const token = crypto.randomUUID();
    await file.save(buffer, {
        metadata: {
            contentType: "audio/mpeg",
            metadata: { firebaseStorageDownloadTokens: token },
        },
    });

    const encodedPath = encodeURIComponent(path);
    const url =
        `https://firebasestorage.googleapis.com/v0/b/${bucket.name}` +
        `/o/${encodedPath}?alt=media&token=${token}`;
    return { url, path };
}

/**
 * 画像（base64）をFirebase Storageに保存し、公開URLを返す。
 * ジャケット画像として一覧に表示するために使う。
 * @param {string} base64 - 画像のbase64データ（プレフィックスなし）
 * @param {string} mediaType - 画像のMIMEタイプ（例: "image/jpeg"）
 * @param {(string|null)} uid - 保存先を分けるためのユーザーID
 * @returns {Promise<{url: string, path: string}>} 画像の公開URLと保存パス
 */
async function saveImageToStorage(base64, mediaType, uid) {
    const id = crypto.randomUUID();
    const ext = "jpg"; //フロントの downscaleToBase64で、どんな画像もcanvasでJPEGに変換
    const path = `covers/${uid || "anon"}/${id}.${ext}`;
    const file = bucket.file(path);

    const token = crypto.randomUUID();
    const buffer = Buffer.from(base64, "base64");   // base64をバイナリに戻す
    await file.save(buffer, {
        metadata: {
            contentType: mediaType,
            metadata: { firebaseStorageDownloadTokens: token },
        },
    });

    const encodedPath = encodeURIComponent(path);
    const url =
        `https://firebasestorage.googleapis.com/v0/b/${bucket.name}` +
        `/o/${encodedPath}?alt=media&token=${token}`;
    return { url, path };
}

/**
 * 検証済みのトークンが、Googleでログインした人のものかを調べる。
 * @param {object} token - 検証済みのIDトークンの中身
 * @returns {boolean} Googleでログインしていれば true、ゲストなら false
 */
function isGoogleUser(token) {
    return Boolean(token?.firebase?.identities?.["google.com"]);
}

/**
 * 保存している曲が上限に達していないか確認する。達していればエラーにする。
 * 古い曲を勝手に消すことはせず、ユーザーに削除してもらう。
 * @param {string} uid - ユーザーID
 * @param {boolean} isMember - Googleでログインしているか
 * @returns {Promise<void>}
 * @throws {HttpsError} 保存できる曲数の上限に達している場合
 */
async function checkSongLimit(uid, isMember) {
    const maxSongs = isMember ? MEMBER_MAX_SONGS : GUEST_MAX_SONGS;
    const snap = await db.collection("generated_music").where("uid", "==", uid).count().get();
    if (snap.data().count < maxSongs) return;

    throw new HttpsError(
        "resource-exhausted",
        isMember
            ? `保存できるのは${maxSongs}曲までです。不要な曲を削除してからお試しください。`
            : `ゲストが保存できるのは${maxSongs}曲までです。不要な曲を削除するか、ログインしてください。`
    );
}

/**
 * 今日の生成回数を1回分使う。上限に達していればエラーにする。
 * 同時に呼ばれても上限を超えないよう、確認と加算を1つのトランザクションで行う。
 * 回数は usage/{uid}/days/{YYYY-MM-DD} に保存する（クライアントからは読み書きできない）。
 * @param {string} uid - ユーザーID
 * @returns {Promise<FirebaseFirestore.DocumentReference>} 加算したドキュメント（回数を戻すときに使う）
 * @throws {HttpsError} 今日の上限に達している場合
 */
async function consumeDailyQuota(uid) {
    // sv-SE は YYYY-MM-DD 形式になる
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
    const ref = db.doc(`usage/${uid}/days/${today}`);

    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const count = snap.exists ? snap.data().count : 0;
        if (count >= DAILY_LIMIT) {
            throw new HttpsError(
                "resource-exhausted",
                `1日に作れるのは${DAILY_LIMIT}曲までです。明日またお試しください。`
            );
        }
        tx.set(ref, { count: count + 1, updatedAt: FieldValue.serverTimestamp() });
    });
    return ref;
}

/**
 * 写真からBGMを生成するメインのCallable関数。
 * フロントから { imageBase64, mediaType, lengthMs } を受け取り、
 * 写真 → Claude（プロンプト生成）→ ElevenLabs（音楽生成）→ Storage（保存）
 * の順に処理して、曲名・コメント・再生URLなどを返す。
 * @returns {Promise<object>} title, reading, prompt, instrumental, audioUrl, storagePath, songId を含むオブジェクト
 * @throws {HttpsError} 未ログインの場合、画像データが無い場合、保存できる曲数・1日の上限に達した場合、または各API処理で失敗した場合
 */
exports.composeBgmFromPhoto = onCall(
    {
        region: "asia-northeast1", // 東京リージョン
        secrets: [ANTHROPIC_API_KEY, ELEVENLABS_API_KEY],
        timeoutSeconds: 300, // 音楽生成の待ち時間を考慮
        memory: "512MiB",
    },
    async (request) => {
        // ログインしていない呼び出しは拒否する（匿名ログインは可）
        const uid = request.auth?.uid;
        if (!uid) {
            throw new HttpsError("unauthenticated", "ログインを確認できませんでした。少し待ってからもう一度お試しください。");
        }

        const { imageBase64, mediaType, lengthMs } = request.data || {};

        if (!imageBase64 || !mediaType) {
            throw new HttpsError("invalid-argument", "画像データが必要です。");
        }

        // 画面から送られる値は書き換えられるため、ログインの種類は検証済みのトークンで判定する。
        // ゲスト（匿名ログイン）のトークンには google.com の情報が入らない
        const isMember = isGoogleUser(request.auth.token);
        const maxLength = isMember ? MEMBER_MAX_LENGTH_MS : GUEST_MAX_LENGTH_MS;

        // lengthMsを下限〜上限の範囲に収める（未指定・異常値はゲストの長さにフォールバック）
        const safeLength = Math.min(Math.max(Number(lengthMs) || GUEST_MAX_LENGTH_MS, MIN_LENGTH_MS), maxLength);

        // 有料のAPIを呼ぶ前に、保存できる曲数を確認し、今日の回数を1回分使う
        await checkSongLimit(uid, isMember);
        const usageRef = await consumeDailyQuota(uid);

        let meta, buffer, songId;
        try {
            // ① プロンプト生成
            meta = await generateMusicPrompt(imageBase64, mediaType, ANTHROPIC_API_KEY.value());

            // ② 音楽生成
            ({ buffer, songId } = await generateMusic(
                meta.prompt,
                meta.instrumental,
                safeLength,
                ELEVENLABS_API_KEY.value()
            ));
        } catch (err) {
            // 曲ができなかったときは、使った1回分を戻す
            await usageRef.update({ count: FieldValue.increment(-1) })
                .catch((e) => console.error("生成回数を戻せませんでした:", e));
            throw err;
        }

        // ③ 保存
        const { url, path } = await saveToStorage(buffer, uid);
        const cover = await saveImageToStorage(imageBase64, mediaType, uid);

        let docId = null;
        try {
            const docRef = await db.collection("generated_music").add({
                uid,
                title: meta.title,
                reading: meta.reading,
                prompt: meta.prompt,
                instrumental: meta.instrumental === true,
                audioUrl: url,
                storagePath: path,
                coverUrl: cover.url,        // 追加：ジャケット画像URL
                coverPath: cover.path,      // 追加：画像の保存パス
                songId,
                createdAt: FieldValue.serverTimestamp(),
            });
            docId = docRef.id;
        } catch (e) {
            console.error("Firestore保存に失敗:", e);
            // 保存は失敗しても、生成した音楽は返す（ライブラリに残らないだけ）
        }

        return {
            id: docId,
            title: meta.title,
            reading: meta.reading,
            prompt: meta.prompt,
            instrumental: meta.instrumental === true,
            audioUrl: url,
            storagePath: path,
            coverUrl: cover.url,
            songId,
        };
    }
);

/**
 * 自分の曲を1つ削除するCallable関数。
 * 音声・ジャケット画像（Storage）と、一覧のデータ（Firestore）をまとめて消す。
 * フロントから { id } を受け取る。1日の生成回数は戻さない。
 * @returns {Promise<{id: string}>} 削除した曲のID
 * @throws {HttpsError} 未ログインの場合、IDが無い場合、曲が無い・他人の曲の場合
 */
exports.deleteMusic = onCall(
    { region: "asia-northeast1" },
    async (request) => {
        const uid = request.auth?.uid;
        if (!uid) {
            throw new HttpsError("unauthenticated", "ログインを確認できませんでした。少し待ってからもう一度お試しください。");
        }

        const { id } = request.data || {};
        if (typeof id !== "string" || !id || id.includes("/")) {
            throw new HttpsError("invalid-argument", "曲のIDが必要です。");
        }

        const ref = db.collection("generated_music").doc(id);
        const snap = await ref.get();
        // 他人の曲かどうかを知られないよう、存在しない場合と同じエラーにする
        if (!snap.exists || snap.data().uid !== uid) {
            throw new HttpsError("not-found", "曲が見つかりませんでした。");
        }

        // ファイルを先に消す。途中で失敗しても一覧に残るので、もう一度削除できる
        const { storagePath, coverPath } = snap.data();
        await Promise.all(
            [storagePath, coverPath]
                .filter(Boolean)
                .map((path) => bucket.file(path).delete({ ignoreNotFound: true }))
        );
        await ref.delete();

        return { id };
    }
);

/**
 * ゲストのときに作った曲を、ログインしたGoogleアカウントへ引き継ぐCallable関数。
 * 登録済みのGoogleアカウントに入り直すとユーザーIDが変わるため、曲の持ち主を書き換える。
 * フロントから { guestToken } を受け取る。これは切り替える前のゲストのIDトークンで、
 * 本人の曲であることの証明に使う（ユーザーIDだけを受け取ると、他人の曲を奪えてしまう）。
 * 引き継ぐと保存できる曲数を超える場合も、曲は消さずにすべて引き継ぐ。
 * @returns {Promise<{count: number}>} 引き継いだ曲数
 * @throws {HttpsError} Googleでログインしていない場合、ゲストのトークンが正しくない場合
 */
exports.claimGuestSongs = onCall(
    { region: "asia-northeast1" },
    async (request) => {
        const uid = request.auth?.uid;
        if (!uid || !isGoogleUser(request.auth.token)) {
            throw new HttpsError("unauthenticated", "Googleでログインしてください。");
        }

        const { guestToken } = request.data || {};
        if (typeof guestToken !== "string" || !guestToken) {
            throw new HttpsError("invalid-argument", "ゲストの情報が必要です。");
        }

        let guest;
        try {
            guest = await getAuth().verifyIdToken(guestToken);
        } catch (e) {
            console.error("ゲストのトークンを確認できません:", e);
            throw new HttpsError("permission-denied", "ゲストの情報を確認できませんでした。");
        }
        // 引き継げるのはゲストの曲だけ（別のGoogleアカウントの曲は移さない）
        if (guest.firebase?.sign_in_provider !== "anonymous" || isGoogleUser(guest)) {
            throw new HttpsError("permission-denied", "ゲストの情報を確認できませんでした。");
        }

        // 一度に書き換えられる数に上限があるため、500曲ずつ移す
        const guestSongs = db.collection("generated_music").where("uid", "==", guest.uid).limit(500);
        let count = 0;
        for (;;) {
            const snap = await guestSongs.get();
            if (snap.empty) return { count };

            const batch = db.batch();
            snap.docs.forEach((doc) => batch.update(doc.ref, { uid }));
            await batch.commit();
            count += snap.size;
        }
    }
);
