import "./style.css";
import { httpsCallable } from "firebase/functions";
import { functions, db, auth } from "./firebase.js";
import { collection, getDocs, query, orderBy, where } from "firebase/firestore";
import {
  signInAnonymously,
  onAuthStateChanged,
  GoogleAuthProvider,
  linkWithPopup,
  signInWithCredential,
  linkWithRedirect,
  getRedirectResult,
  signOut,
} from "firebase/auth";

// 既定の70秒では長い曲の生成が間に合わないことがあるため、関数側の timeoutSeconds: 300 に合わせる
const composeBgm = httpsCallable(functions, "composeBgmFromPhoto", { timeout: 300000 });
const deleteMusicById = httpsCallable(functions, "deleteMusic");
const claimGuestSongs = httpsCallable(functions, "claimGuestSongs");

// Viteの開発サーバーかどうか（trueなら開発、falseなら本番）
const isDev = import.meta.env.DEV;

// 要素を取得
const btnLogin = document.getElementById("btn-login");
const userLabel = document.getElementById("user-label");
const btnLogout = document.getElementById("btn-logout");
const loginHint = document.getElementById("login-hint");
const btnLoginHint = document.getElementById("btn-login-hint");
const fileInput = document.getElementById("photo-input");
const photoFrame = document.getElementById("photo-frame");
const photoPreview = document.getElementById("photo-preview");
const photoPlaceholder = document.getElementById("photo-placeholder");
const trackTitle = document.getElementById("track-title");
const trackComment = document.getElementById("track-comment");
const player = document.getElementById("player");
const photoInner = document.querySelector(".photo-inner");

const btnPlay = document.getElementById("btn-play");
const btnBack = document.getElementById("btn-back");
const btnForward = document.getElementById("btn-forward");

const seekBar = document.getElementById("seek-bar");
const seekFill = document.getElementById("seek-fill");
const timeCurrent = document.getElementById("time-current");
const timeTotal = document.getElementById("time-total");

const generateMusic = document.getElementById("generated-music");
const toast = document.getElementById("toast");

// ===== 匿名ログイン =====
let currentUid = null;

// リダイレクトから戻ってきたときの結果を処理
getRedirectResult(auth).catch((err) => {
  if (err.code === "auth/credential-already-in-use") {
    // 既に使われているアカウントなら、そのアカウントでログインし直す
    switchToExistingAccount(err);
  } else {
    console.error("リダイレクト認証エラー:", err);
  }
});

onAuthStateChanged(auth, (user) => {
  if (user) {
    // ログイン済み（匿名 or 正式）
    currentUid = user.uid;
    showGeneratedMusic();   // ログインできてから一覧を取得
    updateAuthView(user);
  } else {
    // 未ログインなら匿名ログインする
    signInAnonymously(auth).catch((err) => {
      console.error("匿名ログイン失敗:", err);
    });
  }
});

/**
 * ログイン状態（ゲスト or Google）を画面に反映する。
 * @param {import("firebase/auth").User} user - ログイン中のユーザー
 * @returns {void}
 */
function updateAuthView(user) {
  loginHint.hidden = !user.isAnonymous;        // 1分の曲の案内はゲストだけに出す
  if (user.isAnonymous) {
    userLabel.textContent = "ゲストとして利用中";
    btnLogin.style.display = "inline-block";   // 登録ボタンを見せる
    btnLogout.style.display = "none";
  } else {
    const googleData = user.providerData.find(p => p.providerId === "google.com");
    const name = user.displayName || (googleData && googleData.displayName);
    userLabel.textContent = name ? `${name} さん` : "ログイン中";
    btnLogin.style.display = "none";           // 登録済みなら隠す
    btnLogout.style.display = "inline-block";
  }
}

// 案内の中のボタンも、右上のログインボタンと同じ動きにする
btnLoginHint.onclick = () => btnLogin.click();

// ===== Googleアカウントへ登録（昇格）=====
btnLogin.onclick = async () => {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({
    prompt: "select_account",   // 毎回アカウント選択画面を出す
  });

  try {
    if (isDev) {
      // 開発環境：ポップアップ
      await linkWithPopup(auth.currentUser, provider);
      // ゲストからの登録ではIDが変わらず onAuthStateChanged が呼ばれないため、ここで反映する
      updateAuthView(auth.currentUser);
    } else {
      // 本番環境：リダイレクト
      await linkWithRedirect(auth.currentUser, provider);
    }
  } catch (err) {
    if (err.code === "auth/credential-already-in-use") {
      // そのGoogleアカウントが既に別データで使われている場合
      // → そのアカウントでログインし直す
      await switchToExistingAccount(err);
    } else {
      console.error("登録に失敗:", err);
    }
  }
};

/**
 * 登録済みのGoogleアカウントに切り替え、ゲストのときに作った曲を引き継ぐ。
 * 選んだアカウントの情報はエラーに入っているので、アカウント選択をやり直さずに済む。
 * @param {import("firebase/auth").AuthError} linkError - 登録時の credential-already-in-use エラー
 * @returns {Promise<void>}
 */
async function switchToExistingAccount(linkError) {
  let guestToken = null;
  try {
    // 切り替えるとゲストには戻れないため、本人の証明を先に受け取っておく
    const guest = auth.currentUser;
    if (guest?.isAnonymous) guestToken = await guest.getIdToken();

    await signInWithCredential(auth, GoogleAuthProvider.credentialFromError(linkError));
  } catch (err) {
    console.error("ログインに失敗:", err);
    showToast("ログインできませんでした。もう一度お試しください");
    return;
  }
  if (!guestToken) return;

  try {
    const { data } = await claimGuestSongs({ guestToken });
    if (data.count === 0) return;
    showToast(`ゲストで作った${data.count}曲を引き継ぎました`);
    await showGeneratedMusic();
  } catch (err) {
    console.error("曲の引き継ぎに失敗:", err);
    showToast("ログインしましたが、ゲストの曲を引き継げませんでした");
  }
}

// ===== ログアウト =====
btnLogout.onclick = async () => {
  try {
    await signOut(auth);
    // ログアウトすると onAuthStateChanged が user=null で呼ばれ、
    // 自動で匿名ログインし直す（ゲスト状態に戻る）
  } catch (err) {
    console.error("ログアウト失敗:", err);
  }
};

/**
 * 3つのコントロールボタン（再生・戻る・進む）の有効/無効をまとめて切り替える。
 * @param {boolean} enabled - true で有効（押せる）、false で無効（押せない）
 * @returns {void}
 */
function setControlsEnabled(enabled) {
  btnPlay.disabled = !enabled;
  btnBack.disabled = !enabled;
  btnForward.disabled = !enabled;
}
setControlsEnabled(false);   // 最初は押せない

/**
 * ログインボタン（右上と案内の中）の有効/無効をまとめて切り替える。
 * @param {boolean} enabled - true で有効、false で無効
 * @returns {void}
 */
function setLoginEnabled(enabled) {
  btnLogin.disabled = !enabled;
  btnLoginHint.disabled = !enabled;
}

// ===== 写真を選ぶ =====
photoFrame.onclick = () => fileInput.click();

fileInput.onchange = () => {
  const file = fileInput.files[0];
  if (!file) return;

  // プレビューを薄く表示（水アニメの下に）
  const previewUrl = URL.createObjectURL(file);
  photoPreview.src = previewUrl;
  photoPlaceholder.style.display = "none";

  generateBgm(file);
};

/**
 * 写真からBGMを生成する一連の処理。
 * 画像を縮小 → Cloud Functions（composeBgm）を呼び出し →
 * 返ってきた曲名・コメント・音声URLを画面に反映する。
 * 生成中・成功・失敗それぞれでボタンの有効状態を切り替える。
 * @param {File} file - ユーザーが選択した画像ファイル
 * @returns {Promise<void>} 生成と表示が完了すると解決する
 */
async function generateBgm(file) {
  photoFrame.disabled = true;
  setControlsEnabled(false); // 生成中は無効
  setLoginEnabled(false);    // 生成中に切り替えると、できた曲を引き継げないため
  photoInner.classList.add("generating");   // 水アニメ開始

  // 満ちきったタイミングで filled を付ける（気泡が出る）
  const fillTime = 18000;  // CSSの fillUp の秒数に合わせる
  const fillTimer = setTimeout(() => {
    photoInner.classList.add("filled");
  }, fillTime);

  setBouncingText(trackTitle, "♪ 生成中…");
  trackComment.textContent = "写真から音楽を作っています（数十秒）";

  try {
    // ===== テストモード（クレジット消費なし）=====
    // await new Promise(resolve => setTimeout(resolve, fillTime));  // 指定秒待つ
    // trackTitle.textContent = "テスト曲名";
    // trackComment.textContent = "アニメーション確認用のダミーです";

    // ===== 本番モード（クレジット消費あり）=====
    const { base64, mediaType } = await downscaleToBase64(file, 1500, 0.85);
    // 匿名ログインが終わる前に写真を選んだ場合は、ここで済ませる
    await auth.authStateReady();
    if (!auth.currentUser) await signInAnonymously(auth);

    // Googleでログインした人は1分、ゲストは20秒（上限はサーバー側でも確認する）
    const user = auth.currentUser;
    const isMember = !user.isAnonymous;
    // ゲストから登録した直後は古いトークンが残ることがあるため、更新してから送る
    if (isMember) await user.getIdToken(true);
    const res = await composeBgm({ imageBase64: base64, mediaType, lengthMs: isMember ? 60000 : 20000 });
    const { title, reading, audioUrl } = res.data;

    trackTitle.textContent = title || "Untitled";
    trackComment.textContent = reading || "";
    player.src = audioUrl;
    setControlsEnabled(true);   // 曲ができたら有効に
    await showGeneratedMusic(); // Firestoreから一覧を再取得
  } catch (err) {
    console.error(err);
    trackTitle.textContent = "- - -";
    // 上限到達・未ログインは、サーバーからの案内文をそのまま表示する
    const showServerMessage =
      err.code === "functions/resource-exhausted" || err.code === "functions/unauthenticated";
    trackComment.textContent = showServerMessage
      ? err.message
      : "エラーが発生しました。もう一度お試しください";
    setControlsEnabled(false);          // 失敗時は無効のまま
  } finally {
    clearTimeout(fillTimer);
    photoFrame.disabled = false;
    setLoginEnabled(true);
    photoInner.classList.remove("generating");   // 水アニメ終了
    photoInner.classList.remove("filled");
    photoPreview.style.display = "block";          // 写真をはっきり表示
  }
}

/**
 * 文字列を1文字ずつ<span>に分け、順番に跳ねるアニメーションを付けて表示する。
 * @param {HTMLElement} el - 表示先の要素
 * @param {string} text - 表示する文字列
 */
function setBouncingText(el, text) {
  el.innerHTML = "";   // 一旦空に
  [...text].forEach((char, i) => {
    const span = document.createElement("span");
    span.className = "bounce-char";
    span.textContent = char;
    span.style.animationDelay = `${i * 0.08}s`;   // 1文字ずつ遅らせる
    el.appendChild(span);
  });
}

// ===== 再生・ポーズ =====
btnPlay.onclick = () => {
  if (!player.src) return;
  if (player.paused) {
    player.play();
  } else {
    player.pause();
  }
};

// 再生状態に合わせてボタンの見た目を変える
player.onplay = () => {
  btnPlay.classList.add("playing");
};
player.onpause = () => {
  btnPlay.classList.remove("playing");
};

// ===== 10秒スキップ =====
btnBack.onclick = () => {
  if (!player.src) return;
  player.currentTime = Math.max(0, player.currentTime - 10);
};
btnForward.onclick = () => {
  if (!player.src) return;
  player.currentTime = Math.min(player.duration, player.currentTime + 10);
};

// ===== 再生バーの連動 =====
player.ontimeupdate = () => {
  if (!player.duration) return;
  const percent = (player.currentTime / player.duration) * 100;
  seekFill.style.width = percent + "%";
  timeCurrent.textContent = formatTime(player.currentTime);
};

player.onloadedmetadata = () => {
  timeTotal.textContent = formatTime(player.duration);
};

// 再生バーをクリックしてシーク
seekBar.onclick = (e) => {
  if (!player.duration) return;
  const rect = seekBar.getBoundingClientRect();
  const ratio = (e.clientX - rect.left) / rect.width;
  player.currentTime = ratio * player.duration;
};

// 曲が終わったら
player.onended = () => {
  btnPlay.classList.remove("playing");
  seekFill.style.width = "0%";
};

/**
 * 秒数を「分:秒」形式（m:ss）の文字列に変換する。
 * @param {number} sec - 秒数（小数を含む場合あり）
 * @returns {string} "1:05" のような形式。NaN のときは "0:00"
 */
function formatTime(sec) {
  if (isNaN(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

/**
 * 画像ファイルを長辺max px以内に縮小し、base64文字列で返す。
 * canvasに描画し直すため、元画像のEXIF（GPS位置情報・撮影日時など）は
 * この時点で自動的に除去される（プライバシー保護）。
 * @param {File} file - 変換対象の画像ファイル
 * @param {number} max - 長辺の最大ピクセル数（例: 1500）
 * @param {number} quality - JPEG品質（0〜1、例: 0.85）
 * @returns {Promise<{base64: string, mediaType: string}>} base64データとMIMEタイプ
 */
function downscaleToBase64(file, max, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > max || height > max) {
          if (width >= height) { height = Math.round(height * max / width); width = max; }
          else { width = Math.round(width * max / height); height = max; }
        }
        const c = document.createElement("canvas");
        c.width = width; c.height = height;
        c.getContext("2d").drawImage(img, 0, 0, width, height);
        const dataUrl = c.toDataURL("image/jpeg", quality);
        resolve({ base64: dataUrl.split(",")[1], mediaType: "image/jpeg" });
      };
      img.onerror = () => reject(new Error("画像をデコードできませんでした。"));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error("ファイルの読み込みに失敗しました。"));
    reader.readAsDataURL(file);
  });
}

/**
 * 曲をmp3ファイルとして端末に保存する。
 * 曲は別ドメイン（Firebase Storage）にあり、リンクの download 属性が効かないため、
 * 一度データを取得してから保存する。
 * @param {string} url - 音声のURL
 * @param {string} title - 曲名（ファイル名に使う）
 * @param {HTMLButtonElement} button - 押されたボタン（保存中の表示に使う）
 * @returns {Promise<void>}
 */
async function downloadMusic(url, title, button) {
  button.disabled = true;
  button.classList.add("saving");
  try {
    // 再生時のキャッシュを使うと読み込みを拒否されることがあるため、取得し直す
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`ダウンロード失敗: ${res.status}`);
    const blobUrl = URL.createObjectURL(await res.blob());

    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `${toFileName(title)}.mp3`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // 保存が始まる前に消さないよう、少し待ってから解放する
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);

    showToast("ダウンロードしました");
  } catch (err) {
    console.error(err);
    showToast("ダウンロードできませんでした。もう一度お試しください");
  } finally {
    button.disabled = false;
    button.classList.remove("saving");
  }
}

/**
 * 確認してから曲を削除し、一覧を更新する。
 * 削除した曲を再生中だった場合は、プレイヤーを最初の状態に戻す。
 * @param {string} id - 曲のID
 * @param {{title: string, audioUrl: string}} data - 曲のデータ
 * @param {HTMLButtonElement} button - 押されたボタン
 * @returns {Promise<void>}
 */
async function deleteMusic(id, data, button) {
  if (!confirm(`「${data.title}」を削除しますか？\n削除すると元に戻せません。`)) return;

  button.disabled = true;
  try {
    await deleteMusicById({ id });
  } catch (err) {
    console.error(err);
    button.disabled = false;
    showToast("削除できませんでした。もう一度お試しください");
    return;
  }

  if (player.getAttribute("src") === data.audioUrl) resetPlayer();
  showToast("削除しました");
  await showGeneratedMusic();
}

/**
 * プレイヤーと写真の表示を、曲を選ぶ前の状態に戻す。
 * @returns {void}
 */
function resetPlayer() {
  player.pause();
  player.removeAttribute("src");
  player.load();
  setControlsEnabled(false);
  btnPlay.classList.remove("playing");
  seekFill.style.width = "0%";
  timeCurrent.textContent = "0:00";
  timeTotal.textContent = "0:00";
  trackTitle.textContent = "- - -";
  trackComment.textContent = "写真を選んで音楽を生成しよう";
  photoPreview.removeAttribute("src");
  photoPreview.style.display = "none";
  photoPlaceholder.style.display = "";
}

/**
 * 曲名を、ファイル名に使える文字列に変換する。
 * @param {string} title - 曲名
 * @returns {string} 使えない文字を「_」に置き換えた名前。空なら "music"
 */
function toFileName(title) {
  return (title || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "music";
}

let toastTimer;
/**
 * 画面の下に短いメッセージを出し、数秒後に消す。
 * @param {string} message - 表示する文章
 * @returns {void}
 */
function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
}

/**
 * Firestoreから生成済みの音楽を新しい順に取得し、一覧として表示する。
 * 各カードをクリックすると、その曲を再生する。
 * @returns {Promise<void>}
 */
async function showGeneratedMusic() {
  if (!currentUid) return;

  const q = query(
    collection(db, "generated_music"),
    where("uid", "==", currentUid),
    orderBy("createdAt", "desc")
  );

  let snapshot;
  try {
    snapshot = await getDocs(q);
  } catch (err) {
    // 一覧だけの失敗なので、呼び出し元（生成処理など）には伝えない
    console.error("一覧の取得に失敗:", err);
    generateMusic.innerHTML = "<p>一覧を読み込めませんでした</p>";
    return;
  }

  if (snapshot.empty) {
    generateMusic.innerHTML = "<p>まだ音楽がありません</p>";
    return;
  }

  generateMusic.innerHTML = "";

  snapshot.forEach((doc) => {
    const data = doc.data();

    const item = document.createElement("div");
    item.className = "music-card";

    item.innerHTML = /*html*/`
        <img class="music-cover" src="${data.coverUrl || ''}" alt="">
        <div class="music-info">
          <h3 class="music-title">${data.title}</h3>
          <p class="music-reading">${data.reading}</p>
        </div>
        <button class="download-btn">
          <svg viewBox="0 0 24 24" class="icon-download">
            <path d="M12 4v11 M7 11l5 5 5-5 M5 20h14" />
          </svg>
          <svg viewBox="0 0 24 24" class="icon-saving">
            <path d="M12 4a8 8 0 1 1-8 8" />
          </svg>
        </button>
        <button class="delete-btn">
          <svg viewBox="0 0 24 24">
            <path d="M5 7h14 M10 7V4h4v3 M7 7l1 13h8l1-13 M10 11v5 M14 11v5" />
          </svg>
        </button>
    `;

    const btnDownload = item.querySelector(".download-btn");
    btnDownload.setAttribute("aria-label", `「${data.title}」をダウンロード`);
    btnDownload.addEventListener("click", (e) => {
      e.stopPropagation();   // カードのクリック（再生）まで伝えない
      downloadMusic(data.audioUrl, data.title, btnDownload);
    });

    const btnDelete = item.querySelector(".delete-btn");
    btnDelete.setAttribute("aria-label", `「${data.title}」を削除`);
    btnDelete.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteMusic(doc.id, data, btnDelete);
    });

    item.addEventListener("click", () => {
      player.src = data.audioUrl;
      trackTitle.textContent = data.title;
      trackComment.textContent = data.reading;
      if (data.coverUrl) {
        photoPreview.src = data.coverUrl;
        photoPreview.style.display = "block";
        photoPlaceholder.style.display = "none";
      }
      setControlsEnabled(true);   // ページを開き直したあとでも操作できるようにする
      player.play();
    })

    generateMusic.appendChild(item);
  })
}