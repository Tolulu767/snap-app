import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./supabase-config.js";

const viewRoot = document.querySelector("#view-root");
const modalRoot = document.querySelector("#modal-root");
const toast = document.querySelector("#toast");
const statusLabel = document.querySelector("#connection-status");
const inviteButton = document.querySelector("#invite-button");
const signOutButton = document.querySelector("#sign-out-button");
const state = {
  user: null,
  circle: null,
  member: null,
  members: [],
  nicknames: {},
  view: "chats",
  channel: null,
  chatId: null,
  chatVersion: 0,
  seenMessages: new Set(),
  loadVersion: 0
};
let supabase;
let toastTimer;

function isConfigured() {
  return SUPABASE_URL.startsWith("https://")
    && !SUPABASE_URL.includes("YOUR-PROJECT")
    && SUPABASE_ANON_KEY.length > 30
    && !SUPABASE_ANON_KEY.includes("YOUR_SUPABASE");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3500);
}

function reportError(error) {
  console.error(error);
  showToast(error?.message || "Something went wrong. Please try again.");
}

function setStatus(label) {
  statusLabel.innerHTML = `<span></span> ${escapeHtml(label)}`;
}

function setAuthenticatedControls(isSignedIn) {
  inviteButton.hidden = !isSignedIn || state.member?.role !== "owner";
  signOutButton.hidden = !isSignedIn;
  document.querySelector("#profile-name").textContent = state.member?.display_name || "You";
  document.querySelector("#profile-subtitle").textContent = state.user?.email || "Your profile";
}

function currentName() {
  return state.member?.display_name || state.user?.user_metadata?.display_name || "You";
}

function getPeople() {
  const colors = ["maya", "leo", "jules", "sam", "nina", "eli"];
  return state.members
    .filter((member) => member.user_id !== state.user.id)
    .map((member, index) => {
      const name = state.nicknames[member.user_id] || member.display_name;
      const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
      return { ...member, name, initials, color: colors[index % colors.length] };
    });
}

function avatar(person) {
  return `<span class="avatar avatar-${person.color || "you"}" aria-hidden="true">${escapeHtml(person.initials || "Y")}</span>`;
}

function renderSetup() {
  setStatus("SETUP NEEDED");
  setAuthenticatedControls(false);
  viewRoot.innerHTML = `<section class="auth-card">
    <p class="eyebrow">ONE LITTLE SETUP STEP</p>
    <h1>Connect your circle<span class="brand-period">.</span></h1>
    <p class="subheading">Add your Supabase project settings to turn on private chat and photo sharing.</p>
    <ol class="setup-steps"><li>Run <code>supabase-setup.sql</code> in your Supabase SQL Editor.</li><li>Put your project URL and public anon key in <code>supabase-config.js</code>.</li><li>Open this app from a local web server, then refresh.</li></ol>
    <p class="auth-footnote">Use the public anon/publishable key only. Never put a service-role key in the browser.</p>
  </section>`;
}

function renderAuth(mode = "signin", note = "") {
  state.view = "chats";
  setStatus("SIGNED OUT");
  setAuthenticatedControls(false);
  const signingUp = mode === "signup";
  viewRoot.innerHTML = `<section class="auth-card">
    <p class="eyebrow">JUST YOU AND YOUR PEOPLE</p>
    <h1>${signingUp ? "Make your account" : "Welcome back"}<span class="brand-period">.</span></h1>
    <p class="subheading">${signingUp ? "Create an account, then join your friends' circle." : "Sign in to catch up with your circle."}</p>
    ${note ? `<p class="auth-note">${escapeHtml(note)}</p>` : ""}
    <form id="auth-form" class="auth-form" data-mode="${signingUp ? "signup" : "signin"}">
      ${signingUp ? '<label>Your display name<input name="display_name" maxlength="32" autocomplete="name" required></label>' : ""}
      <label>Email<input name="email" type="email" autocomplete="email" required></label>
      <label>Password<input name="password" type="password" minlength="8" autocomplete="${signingUp ? "new-password" : "current-password"}" required></label>
      <button class="primary-button" type="submit">${signingUp ? "Create account" : "Sign in"}</button>
    </form>
    <button class="text-button auth-switch" type="button" data-action="auth-mode" data-mode="${signingUp ? "signin" : "signup"}">${signingUp ? "Already have an account? Sign in" : "New here? Create an account"}</button>
    <p class="auth-footnote">Accounts can sign in, but circle content stays hidden until the owner gives you an invite code.</p>
  </section>`;
}

function renderOnboarding() {
  setStatus("INVITE-ONLY");
  setAuthenticatedControls(true);
  viewRoot.innerHTML = `<section class="auth-card onboarding-card">
    <p class="eyebrow">YOU'RE SIGNED IN</p>
    <h1>Find your circle<span class="brand-period">.</span></h1>
    <p class="subheading">If you are first, create the circle without an invite. Everyone else joins with the owner’s invite code.</p>
    <form id="create-circle-form" class="auth-form">
      <h2>Create the first circle</h2>
      <label>Circle name<input name="circle_name" maxlength="60" placeholder="Our little corner" required></label>
      <label>Your display name<input name="display_name" maxlength="32" value="${escapeHtml(currentName())}" required></label>
      <button class="primary-button" type="submit">Create circle</button>
    </form>
    <div class="form-divider"><span>OR JOIN FRIENDS</span></div>
    <form id="join-circle-form" class="auth-form">
      <label>Invite code<input name="code" maxlength="80" autocomplete="off" required></label>
      <label>Your display name<input name="display_name" maxlength="32" value="${escapeHtml(currentName())}" required></label>
      <button class="secondary-button" type="submit">Join circle</button>
    </form>
  </section>`;
}

function renderHome() {
  if (state.view === "chats") {
    const people = getPeople();
    const rows = people.length
      ? people.map((person) => `<button class="conversation-card" type="button" data-action="open-chat" data-id="${person.user_id}">
          ${avatar(person)}
          <span class="conversation-copy">
            <span class="conversation-topline"><span class="conversation-name">${escapeHtml(person.name)}</span><span class="conversation-time">in your circle</span></span>
            <span class="conversation-preview">Open your private chat</span>
          </span><span class="chat-arrow" aria-hidden="true">→</span>
        </button>`).join("")
      : `<div class="empty-state"><span class="empty-state-icon">♡</span><strong>Your circle is ready for friends.</strong><p>${state.member?.role === "owner" ? "Invite someone to join, then you can chat here." : "Ask the circle owner for an invite."}</p></div>`;

    viewRoot.innerHTML = `<div class="page-heading">
      <div><p class="eyebrow">YOUR PRIVATE CIRCLE</p><h1>Hey, ${escapeHtml(currentName().split(" ")[0])}<span class="brand-period">.</span></h1><p class="subheading">Your chats stay between you and your friends.</p></div>
    </div>
    <section aria-label="Friends in your circle">
      <div class="inbox-heading"><h2>Your friends</h2><span class="member-count">${people.length} ${people.length === 1 ? "friend" : "friends"}</span></div>
      <div class="conversation-list">${rows}</div>
    </section>
    <p class="privacy-footnote">Only signed-in members of <strong>${escapeHtml(state.circle.name)}</strong> can see this circle.</p>`;
  } else if (state.view === "friends") {
    const people = getPeople();
    viewRoot.innerHTML = `<div class="page-heading"><div><p class="eyebrow">ONLY THE PEOPLE YOU INVITE</p><h1>Friends<span class="brand-period">.</span></h1><p class="subheading">Your circle has ${people.length} ${people.length === 1 ? "friend" : "friends"} besides you.</p></div></div>
      <div class="friend-grid">${people.map((person) => `<article class="friend-card">${avatar(person)}<h2>${escapeHtml(person.name)}</h2><p>Circle member</p><button class="small-button" type="button" data-action="edit-name" data-id="${person.user_id}">Change name</button><button class="small-button" type="button" data-action="open-chat" data-id="${person.user_id}">Say hello</button></article>`).join("")}</div>`;
  } else if (state.view === "stories" || state.view === "snaps") {
    viewRoot.innerHTML = `<div class="page-heading"><div><p class="eyebrow">PRIVATE PHOTO SHARING</p><h1>${state.view === "stories" ? "Stories" : "Snaps"}<span class="brand-period">.</span></h1><p class="subheading">Send a photo to a friend from your private chat.</p></div></div>
      <section class="snap-banner"><div><h2>Photos stay in your circle</h2><p>Open a chat and use the photo button to share a picture.</p></div><button class="primary-button" type="button" data-view="chats">Go to chats</button></section>
      <p class="privacy-footnote">Photos are stored in a private bucket and only the two people in that chat can view them.</p>`;
  }
}

function render() {
  setAuthenticatedControls(Boolean(state.user));
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
  });
  if (!state.user) {
    renderAuth();
    return;
  }
  if (!state.member || !state.circle) {
    renderOnboarding();
    return;
  }
  setStatus("CONNECTED");
  renderHome();
}

async function loadAppState() {
  const version = ++state.loadVersion;
  if (!state.user) {
    state.member = null;
    state.circle = null;
    state.members = [];
    setAuthenticatedControls(false);
    renderAuth();
    return;
  }

  setStatus("LOADING");
  const { data: membership, error } = await supabase
    .from("circle_members")
    .select("circle_id,display_name,role,circles(id,name)")
    .eq("user_id", state.user.id)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (version !== state.loadVersion) return;

  if (!membership) {
    state.member = null;
    state.circle = null;
    state.members = [];
    render();
    return;
  }
  if (!membership.circles) throw new Error("Could not load your circle. Check the Supabase setup SQL and row-level security.");

  state.member = membership;
  state.circle = membership.circles;
  const { data: members, error: membersError } = await supabase
    .from("circle_members")
    .select("user_id,display_name,role")
    .eq("circle_id", state.circle.id);
  if (membersError) throw membersError;
  if (version !== state.loadVersion) return;
  state.members = members || [];
  state.nicknames = {};
  state.view = "chats";
  render();
}

function closeModal() {
  state.chatVersion++;
  if (state.channel) {
    void supabase.removeChannel(state.channel);
    state.channel = null;
  }
  state.chatId = null;
  state.seenMessages.clear();
  modalRoot.innerHTML = "";
}

function appendMessage(message, signedPhotoUrl = null) {
  if (state.seenMessages.has(message.id)) return;
  state.seenMessages.add(message.id);

  const node = document.createElement("div");
  node.className = `message ${message.sender_id === state.user.id ? "mine" : ""}`;
  if (message.body) {
    const body = document.createElement("span");
    body.textContent = message.body;
    node.append(body);
  }
  if (signedPhotoUrl) {
    const link = document.createElement("a");
    link.href = signedPhotoUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", "Open shared photo");
    const image = document.createElement("img");
    image.src = signedPhotoUrl;
    image.alt = "Photo shared in this chat";
    link.append(image);
    node.append(link);
  }
  const time = document.createElement("span");
  time.className = "message-time";
  time.textContent = message.sender_id === state.user.id ? "You" : state.peopleById?.[message.sender_id]?.name || "Friend";
  node.append(time);
  const list = modalRoot.querySelector(".chat-messages");
  if (!list) return;
  list.append(node);
  list.scrollTop = list.scrollHeight;
}

async function displayMessage(message) {
  let photoUrl = null;
  if (message.image_path) {
    const { data, error } = await supabase.storage
      .from("chat-photos")
      .createSignedUrl(message.image_path, 60 * 60);
    if (error) throw error;
    photoUrl = data.signedUrl;
  }
  appendMessage(message, photoUrl);
}

async function openChat(friend) {
  closeModal();
  const version = ++state.chatVersion;
  state.peopleById = Object.fromEntries(getPeople().map((person) => [person.user_id, person]));
  const { data: conversationId, error: conversationError } = await supabase.rpc("create_direct_conversation", {
    p_circle_id: state.circle.id,
    p_other_user_id: friend.user_id
  });
  if (conversationError) throw conversationError;
  if (version !== state.chatVersion) return;
  state.chatId = conversationId;
  modalRoot.innerHTML = `<div class="modal-backdrop" data-action="backdrop-close"><section class="modal" role="dialog" aria-modal="true" aria-label="Chat with ${escapeHtml(friend.name)}">
    <header class="modal-header"><div class="modal-heading">${avatar(friend)}<div><h2>${escapeHtml(friend.name)}</h2><p>Private chat · only you two can see it</p></div></div><button class="close-button" type="button" data-action="close" aria-label="Close">×</button></header>
    <div class="chat-messages" aria-live="polite"></div>
    <form class="chat-form" id="message-form">
      <label class="photo-button" for="chat-photo" aria-label="Attach a photo" title="Attach a photo">＋</label>
      <input id="chat-photo" class="chat-photo-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif" aria-label="Choose a photo">
      <span class="selected-photo" aria-live="polite"></span>
      <input name="message" maxlength="2000" placeholder="Write a little something..." aria-label="Message" autocomplete="off">
      <button class="send-button" type="submit" aria-label="Send message">↑</button>
    </form>
    <p class="chat-footnote">Photos up to 8 MB · messages and photos are stored in your Supabase project.</p>
  </section></div>`;

  const { data: messages, error: messagesError } = await supabase
    .from("messages")
    .select("id,conversation_id,sender_id,body,image_path,created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (messagesError) throw messagesError;
  if (version !== state.chatVersion) return;
  for (const message of (messages || []).reverse()) {
    if (version !== state.chatVersion) return;
    await displayMessage(message);
  }
  if (version !== state.chatVersion) return;
  const list = modalRoot.querySelector(".chat-messages");
  if (list) list.scrollTop = list.scrollHeight;

  state.channel = supabase.channel(`conversation-${conversationId}`)
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "messages",
      filter: `conversation_id=eq.${conversationId}`
    }, ({ new: message }) => {
      void displayMessage(message).catch(reportError);
    })
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        showToast("Live updates couldn't connect. Check Supabase Realtime is enabled.");
      }
    });

  modalRoot.querySelector("#chat-photo").addEventListener("change", (event) => {
    const file = event.currentTarget.files[0];
    modalRoot.querySelector(".selected-photo").textContent = file ? file.name : "";
  });
  modalRoot.querySelector("#message-form").addEventListener("submit", (event) => {
    const button = event.currentTarget.querySelector("button[type=submit]");
    button.disabled = true;
    void sendMessage(event, conversationId).catch(reportError).finally(() => {
      if (button.isConnected) button.disabled = false;
    });
  });
  modalRoot.querySelector("#message-form input[name=message]").focus();
}

async function sendMessage(event, conversationId) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = form.elements.message.value.trim();
  const photo = form.querySelector("#chat-photo").files[0];
  if (!body && !photo) return;

  let imagePath = null;
  if (photo) {
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    if (!allowedTypes.has(photo.type)) {
      showToast("Choose a JPG, PNG, WebP, or GIF image.");
      return;
    }
    if (photo.size > 8 * 1024 * 1024) {
      showToast("Photos must be 8 MB or smaller.");
      return;
    }
    const extension = photo.type.split("/")[1].replace("jpeg", "jpg");
    imagePath = `${conversationId}/${state.user.id}/${crypto.randomUUID()}.${extension}`;
    const { error: uploadError } = await supabase.storage
      .from("chat-photos")
      .upload(imagePath, photo, { contentType: photo.type, upsert: false });
    if (uploadError) throw uploadError;
  }

  const { data: message, error } = await supabase
    .from("messages")
    .insert({
      conversation_id: conversationId,
      sender_id: state.user.id,
      body: body || null,
      image_path: imagePath
    })
    .select("id,conversation_id,sender_id,body,image_path,created_at")
    .single();
  if (error) {
    if (imagePath) {
      const { error: cleanupError } = await supabase.storage.from("chat-photos").remove([imagePath]);
      if (cleanupError) console.error("Could not remove an image left behind after a failed message insert.", cleanupError);
    }
    throw error;
  }
  await displayMessage(message);
  form.reset();
  modalRoot.querySelector(".selected-photo").textContent = "";
}

function showInviteCode(code) {
  modalRoot.innerHTML = `<div class="modal-backdrop" data-action="backdrop-close"><section class="modal" role="dialog" aria-modal="true" aria-label="Invite code">
    <header class="modal-header"><div class="modal-heading"><div class="brand-mark" aria-hidden="true">c</div><div><h2>Your invite code</h2><p>Share privately · one use · expires in 7 days</p></div></div><button class="close-button" type="button" data-action="close" aria-label="Close">×</button></header>
    <div class="invite-code-content"><code>${escapeHtml(code)}</code><button class="primary-button" type="button" data-action="copy-invite" data-code="${escapeHtml(code)}">Copy invite code</button><p class="modal-footnote">Your friend needs an account, then they can enter this code to join ${escapeHtml(state.circle.name)}.</p></div>
  </section></div>`;
}

function editFriendName(friend) {
  modalRoot.innerHTML = `<div class="modal-backdrop" data-action="backdrop-close"><section class="modal name-modal" role="dialog" aria-modal="true" aria-label="Change friend's name">
    <header class="modal-header"><div class="modal-heading">${avatar(friend)}<div><h2>Change display name</h2><p>This nickname is only saved on this device.</p></div></div><button class="close-button" type="button" data-action="close" aria-label="Close">×</button></header>
    <form class="name-form" id="nickname-form"><label for="friend-name">Name for ${escapeHtml(friend.name)}</label><input id="friend-name" name="name" maxlength="32" value="${escapeHtml(friend.name)}" required><button class="primary-button" type="submit">Save name</button></form>
  </section></div>`;
  const form = modalRoot.querySelector("#nickname-form");
  form.elements.name.focus();
  form.elements.name.select();
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = form.elements.name.value.trim();
    if (!name) {
      showToast("Please enter a name.");
      return;
    }
    state.nicknames[friend.user_id] = name;
    closeModal();
    render();
    showToast("Nickname changed on this device.");
  });
}

async function handleAuthForm(form) {
  const formData = new FormData(form);
  const email = String(formData.get("email")).trim();
  const password = String(formData.get("password"));
  if (form.dataset.mode === "signup") {
    const displayName = String(formData.get("display_name")).trim();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { display_name: displayName } }
    });
    if (error) throw error;
    if (!data.session) {
      renderAuth("signin", "Account created. Check your email to confirm the address, then sign in.");
      return;
    }
    showToast("Account created.");
  } else {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }
}

async function handleCreateCircle(form) {
  const formData = new FormData(form);
  const name = String(formData.get("circle_name")).trim();
  const displayName = String(formData.get("display_name")).trim();
  const { data: circleId, error } = await supabase.rpc("create_circle", {
    p_name: name,
    p_display_name: displayName
  });
  if (error) throw error;
  const { data: code, error: inviteError } = await supabase.rpc("create_circle_invite", {
    p_circle_id: circleId
  });
  if (inviteError) throw inviteError;
  state.view = "chats";
  await loadAppState();
  showInviteCode(code);
}

async function handleJoinCircle(form) {
  const formData = new FormData(form);
  const { error } = await supabase.rpc("claim_circle_invite", {
    p_code: String(formData.get("code")).trim(),
    p_display_name: String(formData.get("display_name")).trim()
  });
  if (error) throw error;
  await loadAppState();
  showToast("You joined the circle.");
}

async function makeInvite() {
  const { data: code, error } = await supabase.rpc("create_circle_invite", {
    p_circle_id: state.circle.id
  });
  if (error) throw error;
  showInviteCode(code);
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-view], [data-action]");
  if (!button) return;
  if (button.dataset.view) {
    state.view = button.dataset.view;
    render();
    return;
  }
  const action = button.dataset.action;
  if (action === "auth-mode") {
    renderAuth(button.dataset.mode);
  } else if (action === "open-chat") {
    const friend = getPeople().find((person) => person.user_id === button.dataset.id);
    if (friend) void openChat(friend).catch(reportError);
  } else if (action === "edit-name") {
    const friend = getPeople().find((person) => person.user_id === button.dataset.id);
    if (friend) editFriendName(friend);
  } else if (action === "invite") {
    void makeInvite().catch(reportError);
  } else if (action === "sign-out") {
    void supabase.auth.signOut().then(({ error }) => {
      if (error) reportError(error);
    }).catch(reportError);
  } else if (action === "close" || (action === "backdrop-close" && event.target === button)) {
    closeModal();
  } else if (action === "copy-invite") {
    void navigator.clipboard.writeText(button.dataset.code)
      .then(() => showToast("Invite code copied."))
      .catch(reportError);
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  if (form.id === "auth-form") {
    event.preventDefault();
    form.querySelector("button[type=submit]").disabled = true;
    void handleAuthForm(form).catch(reportError).finally(() => {
      const submit = viewRoot.querySelector("#auth-form button[type=submit]");
      if (submit) submit.disabled = false;
    });
  } else if (form.id === "create-circle-form") {
    event.preventDefault();
    void handleCreateCircle(form).catch(reportError);
  } else if (form.id === "join-circle-form") {
    event.preventDefault();
    void handleJoinCircle(form).catch(reportError);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeModal();
});

async function start() {
  if (!isConfigured()) {
    renderSetup();
    return;
  }
  supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  supabase.auth.onAuthStateChange((_event, session) => {
    state.user = session?.user || null;
    setTimeout(() => void loadAppState().catch(reportError), 0);
  });
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  state.user = data.session?.user || null;
  await loadAppState();
}

void start().catch(reportError);
