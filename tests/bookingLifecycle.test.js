/**
 * Isolated lifecycle tests for paid bookings, room claiming, refunds, and listing guards.
 * Runs with plain `node` (no DB connection, no Khalti network calls, no extra dependencies).
 *
 *   npm test
 */
const assert = require("assert");
const path = require("path");
const Module = require("module");

const BACKEND = path.resolve(__dirname, "..");
const notificationModel = require(path.join(BACKEND, "models", "notificationModel"));
const VALID_NOTIFICATION_TYPES = new Set(notificationModel.schema.path("type").enumValues);

process.env.KHALTI_SECRET_KEY = "test_khalti_secret";
process.env.KHALTI_BASE_URL = "https://dev.khalti.com/api/v2";
process.env.CLIENT_URL = "http://localhost:3000";

let db = { users: [], rooms: [], bookings: [], visits: [] };
let notifications = [];
let axiosCalls = [];
let khaltiLookupResult = { status: "Completed", total_amount: 0, transaction_id: "TXN-DEFAULT" };

const getPath = (obj, p) => p.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
const normId = (v) => (v && typeof v === "object" && "_id" in v ? String(v._id) : v == null ? v : String(v));

function matchesValue(actual, cond) {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond) && !("_id" in cond)) {
    for (const [op, val] of Object.entries(cond)) {
      if (op === "$ne") {
        if (normId(actual) === normId(val)) return false;
      } else if (op === "$in") {
        const list = Array.isArray(val) ? val : [];
        if (!list.some((v) => normId(v) === normId(actual))) return false;
      } else if (op === "$exists") {
        if ((actual !== undefined) !== Boolean(val)) return false;
      } else if (op !== "$or") {
        if (normId(actual) !== normId(val)) return false;
      }
    }
    return true;
  }
  if (actual == null && cond == null) return true;
  if (actual == null || cond == null) return false;
  return normId(actual) === normId(cond);
}

function matchesFilter(doc, filter) {
  if (!doc) return false;
  for (const [key, cond] of Object.entries(filter || {})) {
    if (key === "$or") {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
    } else if (key === "$and") {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
    } else if (!matchesValue(getPath(doc, key), cond)) {
      return false;
    }
  }
  return true;
}

function makeDoc(collectionName, raw) {
  const obj = { ...raw };
  Object.defineProperty(obj, "save", {
    enumerable: false,
    configurable: true,
    value: async function () {
      if (this._failSave) throw new Error("Simulated DB save failure");
      const col = db[collectionName];
      const idx = col.findIndex((d) => String(d._id) === String(this._id));
      if (idx === -1) col.push(this);
      else col[idx] = this;
      return this;
    },
  });
  Object.defineProperty(obj, "toObject", {
    enumerable: false,
    configurable: true,
    value: function () { return { ...this }; },
  });
  return obj;
}

function seed(collectionName, rows) {
  db[collectionName] = rows.map((r) => makeDoc(collectionName, r));
}

const findCollectionDocs = (collectionName, filter) =>
  db[collectionName].filter((d) => matchesFilter(d, filter));

function createQuery(docsPromiseFn, isSingle) {
  const q = {
    _populate: [],
    select() { return q; },
    sort() { return q; },
    lean() { return q; },
    populate(arg) { q._populate.push(arg); return q; },
    then(onF, onR) {
      return Promise.resolve()
        .then(() => docsPromiseFn())
        .then((res) => {
          const materialize = (doc) => {
            if (!doc) return null;
            const copy = Object.create(Object.getPrototypeOf(doc));
            for (const key of Reflect.ownKeys(doc)) {
              Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(doc, key));
            }
            if (doc.room) {
              const rId = doc.room._id || doc.room;
              copy.room = db.rooms.find((r) => String(r._id) === String(rId)) || null;
            }
            if (copy.room && copy.room.owner) {
              const oId = copy.room.owner._id || copy.room.owner;
              const owner = db.users.find((u) => String(u._id) === String(oId));
              if (owner) copy.room = { ...copy.room, owner };
            }
            if (doc.tenant) {
              const tId = doc.tenant._id || doc.tenant;
              const tenant = db.users.find((u) => String(u._id) === String(tId));
              if (tenant) copy.tenant = tenant;
            }
            return copy;
          };
          if (isSingle) return materialize(Array.isArray(res) ? res[0] || null : res);
          return (res || []).map(materialize);
        })
        .then(onF, onR);
    },
  };
  return q;
}

function applyUpdate(doc, update) {
  if (!update.$set) return;
  for (const [k, v] of Object.entries(update.$set)) {
    const parts = k.split(".");
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]]) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = v;
  }
}

function fakeModel(collectionName) {
  const constructorFn = function (raw = {}) {
    const id = raw._id || `gen_${collectionName}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    return makeDoc(collectionName, { ...raw, _id: id });
  };
  const m = Object.assign(constructorFn, {
    _queries: { find: [], findOne: [] },
    find(filter = {}) {
      m._queries.find.push(filter);
      return createQuery(() => findCollectionDocs(collectionName, filter), false);
    },
    findOne(filter = {}) {
      m._queries.findOne.push(filter);
      return createQuery(() => findCollectionDocs(collectionName, filter)[0] || null, true);
    },
    findById(id) {
      return createQuery(() => db[collectionName].find((d) => String(d._id) === String(id)) || null, true);
    },
    async exists(filter = {}) {
      const found = findCollectionDocs(collectionName, filter)[0];
      return found ? { _id: found._id } : null;
    },
    async findOneAndUpdate(filter, update, options = {}) {
      // Synchronous match + write before Promise resolution => atomic in single-threaded Node
      const doc = findCollectionDocs(collectionName, filter)[0];
      if (!doc) return null;
      applyUpdate(doc, update);
      return options.new === false ? { ...doc } : doc;
    },
    async findByIdAndUpdate(id, update) {
      const doc = db[collectionName].find((d) => String(d._id) === String(id));
      if (!doc) return null;
      applyUpdate(doc, update);
      return doc;
    },
    async updateMany(filter, update) {
      const docs = findCollectionDocs(collectionName, filter);
      docs.forEach((d) => applyUpdate(d, update));
      return { acknowledged: true, modifiedCount: docs.length };
    },
    async updateOne(filter, update) {
      const doc = findCollectionDocs(collectionName, filter)[0];
      if (doc) applyUpdate(doc, update);
      return { acknowledged: true, modifiedCount: doc ? 1 : 0 };
    },
  });
  return m;
}

const fakeAxios = {
  post: async (url, body) => {
    axiosCalls.push({ url, body });
    if (url.includes("/epayment/lookup/")) return { data: khaltiLookupResult };
    if (url.includes("/epayment/initiate/")) {
      return { data: { pidx: "pidx-new-123", payment_url: "https://dev.khalti.com/test-pay" } };
    }
    throw new Error(`Unexpected axios.post to ${url}`);
  },
};

const fakeNotify = async (io, data) => {
  assert(VALID_NOTIFICATION_TYPES.has(data.type), `Invalid notification enum type: ${data.type}`);
  assert(data.recipient, `Notification missing recipient: ${JSON.stringify(data)}`);
  assert(data.title && data.message, "Notification missing title/message");
  notifications.push(data);
  return data;
};

const modelMap = {
  bookingModel: fakeModel("bookings"),
  roomModel: fakeModel("rooms"),
  visitModel: fakeModel("visits"),
  userModel: {
    find: (filter = {}) => {
      const q = {
        select: () => q,
        sort: () => q,
        lean: () => Promise.resolve(findCollectionDocs("users", filter)),
        then: (onF, onR) => Promise.resolve(findCollectionDocs("users", filter)).then(onF, onR),
      };
      return q;
    },
    findById: (id) => {
      const doc = db.users.find((u) => String(u._id) === String(id)) || null;
      const q = { select: () => q, then: (onF, onR) => Promise.resolve(doc).then(onF, onR) };
      return q;
    },
  },
  messageModel: {
    countDocuments: async () => 0,
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent) {
  if (request === "axios") return fakeAxios;
  if (request.endsWith("middleware/authMiddleware") || request.endsWith("middleware/authRoleMiddleware")) {
    return (req, res, next) => (next ? next() : []);
  }
  if (request.endsWith("middleware/multer")) {
    return { media: { fields: () => (req, res, next) => next() } };
  }
  if (request.endsWith("utils/notify")) return fakeNotify;
  if (parent && parent.filename && !path.relative(BACKEND, parent.filename).startsWith("..")) {
    for (const [key, val] of Object.entries(modelMap)) {
      if (request.endsWith(`models/${key}`) || request.endsWith(`models\\${key}`)) return val;
    }
  }
  return originalLoad.apply(this, arguments);
};

const { finalizePaidBooking, ROOM_UNAVAILABLE_CODE } = require(path.join(BACKEND, "utils", "finalizeBooking"));
const bookingRoutes = require(path.join(BACKEND, "routes", "bookingRoutes"));
const publicRoutes = require(path.join(BACKEND, "routes", "publicRoutes"));
const landlordRoutes = require(path.join(BACKEND, "routes", "landlordRoutes"));
const adminRoutes = require(path.join(BACKEND, "routes", "adminRoutes"));
const tenantRoutes = require(path.join(BACKEND, "routes", "tenantRoutes"));
const visitRoutes = require(path.join(BACKEND, "routes", "visitRoutes"));
const mapRoutes = require(path.join(BACKEND, "routes", "mapRoutes"));
const { reconcileRooms } = require(path.join(BACKEND, "scripts", "reconcileRoomAvailability"));
const { priceBreakdown } = require(path.join(BACKEND, "utils", "pricing"));

function getRouteHandler(router, method, routePath) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  assert(layer, `Route not found: ${method.toUpperCase()} ${routePath}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

async function callRoute(router, method, routePath, { params = {}, body = {}, query = {}, user = {} } = {}) {
  const handler = getRouteHandler(router, method, routePath);
  const res = mockRes();
  const req = { params, body, query, user, app: { get: () => ({}) } };
  await handler(req, res, (err) => { if (err) throw err; });
  return res;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

(async () => {
  await test("finalizePaidBooking closes Applied/Approved/Confirmed, hides room, cancels others' open visits", async () => {
    seed("users", [
      { _id: "tenant1", firstName: "A", lastName: "Winner" },
      { _id: "tenant2", firstName: "B", lastName: "Loser" },
      { _id: "tenant3", firstName: "C", lastName: "Approved" },
      { _id: "owner1", firstName: "O", lastName: "Landlord", payoutAccount: { method: "khalti", accountName: "O", accountNumber: "9800000000" } },
    ]);
    seed("rooms", [{ _id: "room1", title: "Sunny Room", price: 20000, deposit: 20000, isAvailable: true, owner: "owner1" }]);
    seed("bookings", [
      { _id: "b1", room: "room1", tenant: "tenant1", status: "Approved" },
      { _id: "b2", room: "room1", tenant: "tenant2", status: "Applied" },
      { _id: "b3", room: "room1", tenant: "tenant3", status: "Approved" },
      { _id: "b4", room: "room1", tenant: "tenant2", status: "Confirmed" },
      { _id: "b5", room: "room1", tenant: "tenant2", status: "Rejected", closeReason: "landlord_rejected" },
    ]);
    seed("visits", [
      { _id: "v1", room: "room1", tenant: "tenant2", status: "Requested", date: new Date("2026-12-30"), timeSlot: "9:00 AM - 10:00 AM" },
      { _id: "v2", room: "room1", tenant: "tenant3", status: "Approved", date: new Date("2026-12-31"), timeSlot: "2:00 PM - 3:00 PM" },
      { _id: "v3", room: "room1", tenant: "tenant1", status: "Approved", date: new Date("2026-12-31"), timeSlot: "1:00 PM - 2:00 PM" },
      { _id: "v4", room: "room1", tenant: "tenant2", status: "Completed", date: new Date("2026-12-20"), timeSlot: "9:00 AM - 10:00 AM" },
    ]);
    notifications = [];
    const booking = await modelMap.bookingModel.findById("b1");
    const res = await finalizePaidBooking({ booking, sandbox: true, pidx: "P1", transactionId: "T1", io: {}, notify: fakeNotify });
    assert.strictEqual(res.status, "Paid");
    assert.strictEqual(db.rooms[0].isAvailable, false);

    for (const id of ["b2", "b3", "b4"]) {
      const b = db.bookings.find((x) => x._id === id);
      assert.strictEqual(b.status, "Cancelled", `${id} should be Cancelled`);
      assert.strictEqual(b.closeReason, "room_booked");
    }
    assert.strictEqual(db.bookings.find((b) => b._id === "b5").status, "Rejected");

    assert.strictEqual(db.visits.find((v) => v._id === "v1").status, "Cancelled");
    assert.strictEqual(db.visits.find((v) => v._id === "v2").status, "Cancelled");
    assert.strictEqual(db.visits.find((v) => v._id === "v3").status, "Approved", "winner's own visit untouched");
    assert.strictEqual(db.visits.find((v) => v._id === "v4").status, "Completed");

    assert.strictEqual(notifications.filter((n) => n.type === "booking.paid").length, 2);
    assert.strictEqual(notifications.filter((n) => n.type === "booking.cancelled").length, 3);
    assert.strictEqual(notifications.filter((n) => n.type === "visit.cancelled").length, 2);
  });

  await test("finalizePaidBooking is idempotent on already-Paid booking", async () => {
    notifications = [];
    const b = await modelMap.bookingModel.findById("b1");
    await finalizePaidBooking({ booking: b, sandbox: true, pidx: "P1", transactionId: "T1", io: {}, notify: fakeNotify });
    assert.strictEqual(notifications.length, 0);
    assert.strictEqual(db.rooms[0].isAvailable, false);
  });

  await test("finalizePaidBooking blocks a second payment even if room was manually marked available", async () => {
    db.rooms[0].isAvailable = true;
    const b2 = await modelMap.bookingModel.findById("b2");
    b2.status = "Approved";
    b2.closeReason = "";
    notifications = [];
    await assert.rejects(
      finalizePaidBooking({ booking: b2, io: {}, notify: fakeNotify }),
      (err) => err.code === ROOM_UNAVAILABLE_CODE
    );
    assert.strictEqual(b2.status, "Approved", "rejected booking should not be marked Paid");
    assert.strictEqual(db.rooms[0].isAvailable, true, "failed claim must not flip room availability");
    assert.strictEqual(notifications.length, 0);
  });

  await test("finalizePaidBooking atomic claim: two concurrent payments -> exactly one wins", async () => {
    seed("users", [{ _id: "tenantA", firstName: "A" }, { _id: "tenantB", firstName: "B" }, { _id: "owner1", firstName: "O" }]);
    seed("rooms", [{ _id: "roomRace", title: "Race Room", price: 15000, deposit: 10000, isAvailable: true, owner: "owner1" }]);
    seed("bookings", [
      { _id: "bA", room: "roomRace", tenant: "tenantA", status: "Approved" },
      { _id: "bB", room: "roomRace", tenant: "tenantB", status: "Approved" },
    ]);
    seed("visits", []);
    const bA = await modelMap.bookingModel.findById("bA");
    const bB = await modelMap.bookingModel.findById("bB");
    notifications = [];
    const results = await Promise.allSettled([
      finalizePaidBooking({ booking: bA, io: {}, notify: fakeNotify }),
      finalizePaidBooking({ booking: bB, io: {}, notify: fakeNotify }),
    ]);
    assert.strictEqual(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.strictEqual(results.filter((r) => r.status === "rejected").length, 1);
    assert.strictEqual(db.rooms[0].isAvailable, false);
    assert.strictEqual(db.bookings.filter((b) => b.status === "Paid").length, 1);
  });

  await test("finalizePaidBooking rolls back room availability when booking.save() fails", async () => {
    seed("users", [{ _id: "tenantA", firstName: "A" }, { _id: "owner1", firstName: "O" }]);
    seed("rooms", [{ _id: "roomS", title: "Save Room", price: 12000, deposit: 0, isAvailable: true, owner: "owner1" }]);
    const bS = makeDoc("bookings", { _id: "bS", room: "roomS", tenant: "tenantA", status: "Approved", _failSave: true });
    db.bookings = [bS];
    const booking = await modelMap.bookingModel.findById("bS");
    booking._failSave = true;
    await assert.rejects(
      finalizePaidBooking({ booking, io: {}, notify: fakeNotify }),
      /Simulated DB save failure/
    );
    assert.strictEqual(db.rooms[0].isAvailable, true);
  });

  await test("khalti/verify happy path marks booking Paid", async () => {
    seed("users", [{ _id: "tenant1", firstName: "A", lastName: "T", email: "a@t.com" }, { _id: "owner1", firstName: "O", lastName: "L", email: "o@t.com" }]);
    seed("rooms", [{ _id: "roomV", title: "Verify Room", price: 20000, deposit: 10000, isAvailable: true, owner: "owner1" }]);
    const breakdown = priceBreakdown(db.rooms[0]);
    seed("bookings", [{ _id: "bV", room: "roomV", tenant: "tenant1", status: "Approved", payment: { pidx: "pidx-ok", amount: breakdown.total } }]);
    khaltiLookupResult = { status: "Completed", total_amount: breakdown.total * 100, transaction_id: "TXN-OK-1" };
    notifications = [];
    const res = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: "bV" }, body: { pidx: "pidx-ok" }, user: { id: "tenant1" },
    });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(db.rooms[0].isAvailable, false);
  });

  await test("khalti/verify flags late payment on closed booking for refund (and is idempotent on retry)", async () => {
    const breakdown = priceBreakdown(db.rooms[0]);
    seed("bookings", [
      { _id: "bWin", room: "roomV", tenant: "tenant1", status: "Paid" },
      { _id: "bLose", room: "roomV", tenant: "tenant1", status: "Cancelled", closeReason: "room_booked", payment: { pidx: "pidx-late", amount: breakdown.total } },
    ]);
    khaltiLookupResult = { status: "Completed", total_amount: breakdown.total * 100, transaction_id: "TXN-LATE-1" };
    notifications = [];
    axiosCalls = [];
    const res = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: "bLose" }, body: { pidx: "pidx-late" }, user: { id: "tenant1" },
    });
    assert.strictEqual(res.statusCode, 409, JSON.stringify(res.body));
    const stored = db.bookings.find((b) => b._id === "bLose");
    assert.strictEqual(stored.status, "Cancelled");
    assert.strictEqual(stored.payment.refundRequired, true);
    assert.strictEqual(stored.payment.receiptNo, undefined);
    assert(axiosCalls.some((c) => c.url.includes("/lookup/")));

    const notifCount = notifications.length;
    const axiosCount = axiosCalls.length;
    const res2 = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: "bLose" }, body: { pidx: "pidx-late" }, user: { id: "tenant1" },
    });
    assert.strictEqual(res2.statusCode, 409);
    assert.strictEqual(axiosCalls.length, axiosCount);
    assert.strictEqual(notifications.length, notifCount);

    // Closed booking with unknown pidx -> 400 without Khalti call
    axiosCalls = [];
    const res3 = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: "bLose" }, body: { pidx: "unknown-pidx" }, user: { id: "tenant1" },
    });
    assert.strictEqual(res3.statusCode, 400);
    assert.strictEqual(axiosCalls.length, 0);
  });

  await test("khalti/verify closes still-Approved booking and flags refund if room lost in a race", async () => {
    const breakdown = priceBreakdown({ price: 20000, deposit: 10000 });
    seed("rooms", [{ _id: "roomRace2", title: "Raced Room", price: 20000, deposit: 10000, isAvailable: false, owner: "owner1" }]);
    seed("bookings", [
      { _id: "bWinner", room: "roomRace2", tenant: "tenant1", status: "Paid" },
      { _id: "bRaced", room: "roomRace2", tenant: "tenant1", status: "Approved", payment: { pidx: "pidx-raced" } },
    ]);
    khaltiLookupResult = { status: "Completed", total_amount: breakdown.total * 100, transaction_id: "TXN-RACED" };
    notifications = [];
    const res = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: "bRaced" }, body: { pidx: "pidx-raced" }, user: { id: "tenant1" },
    });
    assert.strictEqual(res.statusCode, 409);
    const b = db.bookings.find((x) => x._id === "bRaced");
    assert.strictEqual(b.status, "Cancelled");
    assert.strictEqual(b.closeReason, "room_booked");
    assert.strictEqual(b.payment.refundRequired, true);
  });

  await test("khalti/initiate rejects unavailable rooms and already-paid rooms without calling Khalti", async () => {
    seed("rooms", [{ _id: "roomI", title: "Init Room", price: 20000, deposit: 0, isAvailable: false, owner: "owner1" }]);
    seed("bookings", [{ _id: "bI", room: "roomI", tenant: "tenant1", status: "Approved" }]);
    axiosCalls = [];
    const r1 = await callRoute(bookingRoutes, "post", "/:id/khalti/initiate", {
      params: { id: "bI" }, user: { id: "tenant1" },
    });
    assert.strictEqual(r1.statusCode, 409);

    db.rooms[0].isAvailable = true;
    db.bookings.push(makeDoc("bookings", { _id: "bOtherPaid", room: "roomI", tenant: "someoneElse", status: "Paid" }));
    const r2 = await callRoute(bookingRoutes, "post", "/:id/khalti/initiate", {
      params: { id: "bI" }, user: { id: "tenant1" },
    });
    assert.strictEqual(r2.statusCode, 409);
    assert.strictEqual(axiosCalls.length, 0);
  });

  await test("public-rooms/:id returns booked room while list endpoint still hides booked rooms", async () => {
    const roomModel = modelMap.roomModel;
    seed("rooms", [{ _id: "507f1f77bcf86cd799439011", title: "Booked Room", price: 20000, deposit: 0, isAvailable: false, owner: "owner1", verificationStatus: "approved" }]);
    roomModel._queries.find = [];
    roomModel._queries.findOne = [];

    const r1 = await callRoute(publicRoutes, "get", "/public-rooms/:id", { params: { id: "507f1f77bcf86cd799439011" } });
    assert.strictEqual(r1.statusCode, 200);
    assert.strictEqual(r1.body.room.isAvailable, false);
    assert.strictEqual(roomModel._queries.findOne[0].isAvailable, undefined);

    const rList = await callRoute(publicRoutes, "get", "/public-rooms", {});
    assert.strictEqual(rList.body.rooms.length, 0);
  });

  await test("delete/edit/approve guards protect paid rooms and keep landlord approve working", async () => {
    seed("users", [{ _id: "owner1", firstName: "O", lastName: "L" }]);
    seed("rooms", [{ _id: "roomP", title: "Paid Room", price: 10000, owner: "owner1", isAvailable: false }]);
    seed("bookings", [{ _id: "bp", room: "roomP", tenant: "tenant1", status: "Paid" }]);
    notifications = [];

    const rDelete = await callRoute(landlordRoutes, "delete", "/delete-room/:id", {
      params: { id: "roomP" }, user: { id: "owner1" },
    });
    assert.strictEqual(rDelete.statusCode, 409);

    const rAdminDelete = await callRoute(adminRoutes, "delete", "/rooms/:id", {
      params: { id: "roomP" }, user: { id: "admin1", role: "admin" },
    });
    assert.strictEqual(rAdminDelete.statusCode, 409);

    // Admin availability endpoint is now hide/show — never flips occupancy isAvailable
    const rAdminHide = await callRoute(adminRoutes, "patch", "/rooms/:id/availability", {
      params: { id: "roomP" }, body: { isPaused: true }, user: { id: "admin1" },
    });
    assert.strictEqual(rAdminHide.statusCode, 200);
    assert.strictEqual(db.rooms[0].adminHidden, true);
    assert.strictEqual(db.rooms[0].isAvailable, false);

    const rAdminShow = await callRoute(adminRoutes, "patch", "/rooms/:id/availability", {
      params: { id: "roomP" }, body: { isPaused: false }, user: { id: "admin1" },
    });
    assert.strictEqual(rAdminShow.statusCode, 200);
    assert.strictEqual(db.rooms[0].adminHidden, false);
    assert.strictEqual(db.rooms[0].isAvailable, false, "admin unhide must not un-occupy a booked room");

    // edit-room ignores manual isAvailable
    const rEdit = await callRoute(landlordRoutes, "patch", "/edit-room/:id", {
      params: { id: "roomP" }, body: { title: "New Title", isAvailable: true }, user: { id: "owner1" },
    });
    assert.strictEqual(rEdit.statusCode, 200, JSON.stringify(rEdit.body));
    assert.strictEqual(db.rooms[0].title, "New Title");
    assert.strictEqual(db.rooms[0].isAvailable, false, "edit-room must ignore isAvailable:true on booked room");

    const rEditFalse = await callRoute(landlordRoutes, "patch", "/edit-room/:id", {
      params: { id: "roomP" }, body: { isAvailable: false }, user: { id: "owner1" },
    });
    assert.strictEqual(rEditFalse.statusCode, 200, JSON.stringify(rEditFalse.body));
    assert.strictEqual(db.rooms[0].isAvailable, false);

    seed("bookings", [{ _id: "br", room: "roomP", tenant: "tenant1", status: "Cancelled", payment: { refundRequired: true } }]);
    const rDelRefund = await callRoute(landlordRoutes, "delete", "/delete-room/:id", {
      params: { id: "roomP" }, user: { id: "owner1" },
    });
    assert.strictEqual(rDelRefund.statusCode, 409);

    // Approving on an occupied or paused room is blocked
    seed("bookings", [{ _id: "bApply", room: "roomP", tenant: "tenant2", status: "Applied" }]);
    db.rooms[0].isAvailable = true;
    db.rooms[0].isPaused = true;
    const rApprovePaused = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: "bApply" }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(rApprovePaused.statusCode, 409, "cannot approve on a paused room");

    db.rooms[0].isPaused = false;
    db.rooms[0].isAvailable = false;
    const rApproveBlocked = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: "bApply" }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(rApproveBlocked.statusCode, 409);

    // Approving on an available, unpaused room still works (regression check for owner._id check)
    db.rooms[0].isAvailable = true;
    db.rooms[0].isPaused = false;
    const rApproveOk = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: "bApply" }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(rApproveOk.statusCode, 200, JSON.stringify(rApproveOk.body));
    assert.strictEqual(db.bookings[0].status, "Approved");
  });

  await test("Full lifecycle: apply -> approve -> pay -> occupy -> move-out -> re-list -> new tenant pays; history & earnings preserved", async () => {
    seed("users", [
      { _id: "owner1", role: "landlord", firstName: "O", lastName: "Landlord", email: "o@t.com" },
      { _id: "owner2", role: "landlord", firstName: "Other", lastName: "Owner" },
      { _id: "tenant1", role: "tenant", firstName: "First", lastName: "Tenant", email: "t1@t.com" },
      { _id: "tenant2", role: "tenant", firstName: "Second", lastName: "Tenant", email: "t2@t.com" },
      { _id: "admin1", role: "admin", firstName: "Ad", lastName: "Min" },
    ]);
    seed("rooms", [{
      _id: "roomL", title: "Lifecycle Room", price: 20000, deposit: 10000, category: "room",
      isAvailable: true, isPaused: false, adminHidden: false, owner: "owner1", verificationStatus: "approved",
    }]);
    seed("bookings", []);
    seed("visits", []);
    notifications = [];

    // 1. Tenant 1 applies and is approved
    const apply1 = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId: "roomL" }, user: { id: "tenant1" },
    });
    assert.strictEqual(apply1.statusCode, 201, JSON.stringify(apply1.body));
    const b1Id = apply1.body.booking._id;
    const approve1 = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: b1Id }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(approve1.statusCode, 200);

    // 2. Tenant 1 pays via Khalti verify
    const breakdown = priceBreakdown(db.rooms[0]);
    khaltiLookupResult = { status: "Completed", total_amount: breakdown.total * 100, transaction_id: "TXN-L1" };
    db.bookings.find((b) => String(b._id) === String(b1Id)).payment = { pidx: "pidx-L1" };
    const pay1 = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: b1Id }, body: { pidx: "pidx-L1" }, user: { id: "tenant1" },
    });
    assert.strictEqual(pay1.statusCode, 200, JSON.stringify(pay1.body));
    const storedB1 = db.bookings.find((b) => String(b._id) === String(b1Id));
    assert.strictEqual(storedB1.status, "Paid");
    assert.strictEqual(db.rooms[0].isAvailable, false, "paid room is occupied (isAvailable=false)");
    const receipt1 = storedB1.payment.receiptNo;
    assert(receipt1);

    // Agreement + recurring rent recorded
    storedB1.agreement = { completedAt: new Date("2026-11-05"), tenantSigned: true, landlordSigned: true };
    storedB1.moveIn = { date: new Date("2026-11-10"), confirmedAt: new Date("2026-11-01") };
    storedB1.rentPayments = [{ month: "December 2026", amount: 20000, status: "paid" }];
    await storedB1.save();

    // my-rooms shows occupancy + tenant info; tenants ledger shows active tenant
    const myRooms1 = await callRoute(landlordRoutes, "get", "/my-rooms", { user: { id: "owner1" } });
    assert.strictEqual(myRooms1.body.rooms[0].activeBooking?._id?.toString?.() || String(myRooms1.body.rooms[0].activeBooking?._id), String(b1Id));
    const tenants1 = await callRoute(landlordRoutes, "get", "/tenants", { user: { id: "owner1" } });
    assert.strictEqual(tenants1.body.tenants.length, 1);

    // 2b. Defense-in-depth: even if legacy code flips isAvailable=true, active tenancy blocks apply/visit
    db.rooms[0].isAvailable = true;
    const selfReapply = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId: "roomL" }, user: { id: "tenant1" },
    });
    assert.strictEqual(selfReapply.statusCode, 409);
    const otherApplyWhilePaid = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId: "roomL" }, user: { id: "tenant2" },
    });
    assert.strictEqual(otherApplyWhilePaid.statusCode, 409);
    const visitWhilePaid = await callRoute(visitRoutes, "post", "/", {
      body: { roomId: "roomL", date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), timeSlot: "9:00 AM - 10:00 AM" },
      user: { id: "tenant2" },
    });
    assert.strictEqual(visitWhilePaid.statusCode, 409);
    db.rooms[0].isAvailable = false;

    // 3. Pause / resume on an occupied room never flips occupancy
    const pauseOcc = await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: "roomL" }, body: { isPaused: true }, user: { id: "owner1" },
    });
    assert.strictEqual(pauseOcc.statusCode, 200);
    assert.strictEqual(db.rooms[0].isPaused, true);
    assert.strictEqual(db.rooms[0].isAvailable, false);
    const resumeOcc = await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: "roomL" }, body: { isPaused: false }, user: { id: "owner1" },
    });
    assert.strictEqual(resumeOcc.statusCode, 200);
    assert.strictEqual(db.rooms[0].isPaused, false);
    assert.strictEqual(db.rooms[0].isAvailable, false);

    // 4. Ownership + validation on end-tenancy
    const wrongOwner = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: b1Id }, body: {}, user: { id: "owner2" },
    });
    assert.strictEqual(wrongOwner.statusCode, 403);
    const badDate = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: b1Id }, body: { moveOutDate: "not-a-date" }, user: { id: "owner1" },
    });
    assert.strictEqual(badDate.statusCode, 400);
    const rolloverDate = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: b1Id }, body: { moveOutDate: "2026-02-31" }, user: { id: "owner1" },
    });
    assert.strictEqual(rolloverDate.statusCode, 400);
    const otherPause = await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: "roomL" }, body: { isPaused: true }, user: { id: "owner2" },
    });
    assert.strictEqual(otherPause.statusCode, 404);

    // 5. End tenancy (default re-lists automatically)
    notifications = [];
    const end1 = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: b1Id },
      body: { moveOutDate: "2026-12-29", note: "Relocated for work" },
      user: { id: "owner1" },
    });
    assert.strictEqual(end1.statusCode, 200, JSON.stringify(end1.body));
    const afterEndB1 = db.bookings.find((b) => String(b._id) === String(b1Id));
    assert.strictEqual(afterEndB1.status, "Paid", "historical booking status stays Paid");
    assert(afterEndB1.moveOut?.endedAt, "moveOut.endedAt set");
    assert.strictEqual(afterEndB1.moveOut.note, "Relocated for work");
    assert.strictEqual(afterEndB1.payment.receiptNo, receipt1, "receipt preserved");
    assert(afterEndB1.agreement?.completedAt, "agreement preserved");
    assert.strictEqual(db.rooms[0].isAvailable, true, "room is vacant again (isAvailable=true)");
    assert.strictEqual(db.rooms[0].isPaused, false, "room re-listed automatically");

    // Notifications: tenant + admin receive tenancy.ended
    const endedNotifs = notifications.filter((n) => n.type === "tenancy.ended");
    assert(endedNotifs.some((n) => String(n.recipient) === "tenant1"), "tenant notified of move-out");
    assert(endedNotifs.some((n) => String(n.recipient) === "admin1"), "admin notified of move-out");

    // 6. Double move-out rejected without duplicate notifications
    notifications = [];
    const endAgain = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: b1Id }, body: {}, user: { id: "owner1" },
    });
    assert.strictEqual(endAgain.statusCode, 409);
    assert.strictEqual(notifications.length, 0);

    // 7. Post-move-out guards & ledgers
    const rentAfterEnd = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/rent-payments", {
      params: { bookingId: b1Id }, body: { month: "January 2027", amount: 20000 }, user: { id: "owner1" },
    });
    assert.strictEqual(rentAfterEnd.statusCode, 400);

    const moveInAfterEnd = await callRoute(bookingRoutes, "patch", "/:id/move-in", {
      params: { id: b1Id }, body: { instructions: "late change" }, user: { id: "owner1" },
    });
    assert.strictEqual(moveInAfterEnd.statusCode, 400);

    const tenantsAfterEnd = await callRoute(landlordRoutes, "get", "/tenants", { user: { id: "owner1" } });
    assert.strictEqual(tenantsAfterEnd.body.tenants.length, 0, "ended tenancy removed from active tenants ledger");

    const earningsAfterEnd = await callRoute(landlordRoutes, "get", "/earnings", { user: { id: "owner1" } });
    assert.strictEqual(earningsAfterEnd.body.entries.length, 1, "ended tenancy still in earnings history");
    assert.strictEqual(earningsAfterEnd.body.entries[0].receiptNo, receipt1);
    assert.strictEqual(earningsAfterEnd.body.recurringRentCollected || earningsAfterEnd.body.summary.recurringRentCollected, 20000);
    assert(earningsAfterEnd.body.entries[0].moveOut, "earnings entry includes moveOut info");

    const myRoomsAfterEnd = await callRoute(landlordRoutes, "get", "/my-rooms", { user: { id: "owner1" } });
    assert.strictEqual(myRoomsAfterEnd.body.rooms[0].activeBooking, null);

    const delAfterEnd = await callRoute(landlordRoutes, "delete", "/delete-room/:id", {
      params: { id: "roomL" }, user: { id: "owner1" },
    });
    assert.strictEqual(delAfterEnd.statusCode, 409, "delete stays blocked for paid history even after move-out");

    // Room appears in public browse again
    const pubAfterEnd = await callRoute(publicRoutes, "get", "/public-rooms", {});
    assert.strictEqual(pubAfterEnd.body.rooms.length, 1);

    // 8. Ex-tenant can re-apply (ended Paid does not block); new tenant also applies & wins
    const reapply = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId: "roomL" }, user: { id: "tenant1" },
    });
    assert.strictEqual(reapply.statusCode, 201, JSON.stringify(reapply.body));
    const apply2 = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId: "roomL" }, user: { id: "tenant2" },
    });
    assert.strictEqual(apply2.statusCode, 201, JSON.stringify(apply2.body));
    const b2Id = apply2.body.booking._id;

    const approve2 = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: b2Id }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(approve2.statusCode, 200, JSON.stringify(approve2.body));

    khaltiLookupResult = { status: "Completed", total_amount: breakdown.total * 100, transaction_id: "TXN-L2" };
    db.bookings.find((b) => String(b._id) === String(b2Id)).payment = { pidx: "pidx-L2" };
    const pay2 = await callRoute(bookingRoutes, "post", "/:id/khalti/verify", {
      params: { id: b2Id }, body: { pidx: "pidx-L2" }, user: { id: "tenant2" },
    });
    assert.strictEqual(pay2.statusCode, 200, JSON.stringify(pay2.body));

    const finalB1 = db.bookings.find((b) => String(b._id) === String(b1Id));
    assert.strictEqual(finalB1.status, "Paid", "old tenant's Paid record untouched by new tenant's payment");
    assert.strictEqual(finalB1.payment.receiptNo, receipt1);
    assert(finalB1.moveOut?.endedAt);

    const closedReapply = db.bookings.find((b) => String(b._id) === String(reapply.body.booking._id));
    assert.strictEqual(closedReapply.status, "Cancelled");
    assert.strictEqual(closedReapply.closeReason, "room_booked");

    const storedB2 = db.bookings.find((b) => String(b._id) === String(b2Id));
    assert.strictEqual(storedB2.status, "Paid");
    assert.notStrictEqual(storedB2.payment.receiptNo, receipt1);
    assert.strictEqual(db.rooms[0].isAvailable, false);

    const earningsFinal = await callRoute(landlordRoutes, "get", "/earnings", { user: { id: "owner1" } });
    assert.strictEqual(earningsFinal.body.entries.length, 2, "both tenancies counted in lifetime earnings");
    const tenantsFinal = await callRoute(landlordRoutes, "get", "/tenants", { user: { id: "owner1" } });
    assert.strictEqual(tenantsFinal.body.tenants.length, 1, "only new tenant is active");
    assert.strictEqual(String(tenantsFinal.body.tenants[0]._id), String(b2Id));
  });

  await test("Move-out keepHidden and pre-existing landlord pause keep the room hidden from browse until resumed", async () => {
    seed("users", [
      { _id: "owner1", role: "landlord", firstName: "O", lastName: "L" },
      { _id: "tenant1", role: "tenant", firstName: "T", lastName: "One" },
      { _id: "admin1", role: "admin", firstName: "A", lastName: "D" },
    ]);
    seed("rooms", [
      { _id: "roomKH", title: "Keep Hidden Room", price: 15000, category: "room", isAvailable: false, isPaused: false, owner: "owner1", verificationStatus: "approved" },
      { _id: "roomPreP", title: "Already Paused Room", price: 15000, category: "room", isAvailable: false, isPaused: true, owner: "owner1", verificationStatus: "approved" },
    ]);
    seed("bookings", [
      { _id: "bKH", room: "roomKH", tenant: "tenant1", status: "Paid" },
      { _id: "bPreP", room: "roomPreP", tenant: "tenant1", status: "Paid" },
    ]);
    seed("visits", []);
    notifications = [];

    const r1 = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: "bKH" }, body: { keepHidden: true }, user: { id: "owner1" },
    });
    assert.strictEqual(r1.statusCode, 200, JSON.stringify(r1.body));
    const roomKH = db.rooms.find((r) => r._id === "roomKH");
    assert.strictEqual(roomKH.isAvailable, true, "room is vacant");
    assert.strictEqual(roomKH.isPaused, true, "keepHidden pauses the listing");

    // Pre-existing pause is respected even when keepHidden omitted
    const r2 = await callRoute(landlordRoutes, "post", "/bookings/:bookingId/end-tenancy", {
      params: { bookingId: "bPreP" }, body: {}, user: { id: "owner1" },
    });
    assert.strictEqual(r2.statusCode, 200);
    const roomPreP = db.rooms.find((r) => r._id === "roomPreP");
    assert.strictEqual(roomPreP.isAvailable, true);
    assert.strictEqual(roomPreP.isPaused, true);

    const pub1 = await callRoute(publicRoutes, "get", "/public-rooms", {});
    assert.strictEqual(pub1.body.rooms.length, 0, "neither paused room appears in browse");

    // Explicit keepHidden: false resumes even an already-paused room
    const rResume = await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: "roomKH" }, body: { isPaused: false }, user: { id: "owner1" },
    });
    assert.strictEqual(rResume.statusCode, 200);
    const pub2 = await callRoute(publicRoutes, "get", "/public-rooms", {});
    assert.strictEqual(pub2.body.rooms.length, 1);
    assert.strictEqual(pub2.body.rooms[0]._id, "roomKH");
  });

  await test("Pause/resume and admin hide/show gate browse, map, apply, visit, approve and payment — direct detail still opens", async () => {
    const roomId = "507f1f77bcf86cd799439012";
    seed("users", [
      { _id: "owner1", role: "landlord", firstName: "O", lastName: "L" },
      { _id: "tenant1", role: "tenant", firstName: "T", lastName: "One" },
      { _id: "admin1", role: "admin", firstName: "A", lastName: "D" },
    ]);
    seed("rooms", [{
      _id: roomId, title: "Pause Test Room", price: 18000, deposit: 5000, category: "room",
      isAvailable: true, isPaused: false, adminHidden: false, owner: "owner1", verificationStatus: "approved",
      locationName: "Kathmandu",
    }]);
    seed("bookings", [{ _id: "bPend", room: roomId, tenant: "tenant1", status: "Applied" }]);
    seed("visits", []);
    axiosCalls = [];

    const pubCount = async () => (await callRoute(publicRoutes, "get", "/public-rooms", {})).body.rooms.length;
    const mapCount = async () => (await callRoute(mapRoutes, "get", "/map-rooms", {})).body.rooms.length;
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    assert.strictEqual(await pubCount(), 1);
    assert.strictEqual(await mapCount(), 1);

    // Landlord pauses
    const p1 = await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: roomId }, body: { isPaused: true }, user: { id: "owner1" },
    });
    assert.strictEqual(p1.statusCode, 200);
    assert.strictEqual(await pubCount(), 0, "paused room hidden from browse");
    assert.strictEqual(await mapCount(), 0, "paused room hidden from map");

    const detail = await callRoute(publicRoutes, "get", "/public-rooms/:id", { params: { id: roomId } });
    assert.strictEqual(detail.statusCode, 200, "direct detail link still opens for paused room");
    assert.strictEqual(detail.body.room.isPaused, true);

    const applyPaused = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId }, user: { id: "tenant1" },
    });
    assert.strictEqual(applyPaused.statusCode, 404, "apply blocked while paused");

    const visitPaused = await callRoute(visitRoutes, "post", "/", {
      body: { roomId, date: tomorrow, timeSlot: "9:00 AM - 10:00 AM" }, user: { id: "tenant1" },
    });
    assert.strictEqual(visitPaused.statusCode, 404, "visit blocked while paused");

    const approveWhilePaused = await callRoute(landlordRoutes, "patch", "/bookings/:bookingId", {
      params: { bookingId: "bPend" }, body: { status: "Approved" }, user: { id: "owner1" },
    });
    assert.strictEqual(approveWhilePaused.statusCode, 409, "approve blocked while paused");

    // Even if booking was already Approved before pause, initiate payment is blocked
    db.bookings[0].status = "Approved";
    const initPaused = await callRoute(bookingRoutes, "post", "/:id/khalti/initiate", {
      params: { id: "bPend" }, user: { id: "tenant1" },
    });
    assert.strictEqual(initPaused.statusCode, 409);
    assert.strictEqual(axiosCalls.length, 0, "Khalti initiate not called on paused room");

    // finalizePaidBooking cannot claim a paused room (even with isAvailable: true)
    const bookingObj = await modelMap.bookingModel.findById("bPend");
    await assert.rejects(
      finalizePaidBooking({ booking: bookingObj, io: {}, notify: fakeNotify }),
      (err) => err.code === ROOM_UNAVAILABLE_CODE
    );
    assert.strictEqual(db.bookings[0].status, "Approved");

    // Admin hide sets adminHidden; landlord pause stays independent
    db.bookings[0].status = "Applied";
    await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: roomId }, body: { isPaused: false }, user: { id: "owner1" },
    });
    assert.strictEqual(await pubCount(), 1, "landlord resume makes room visible again");

    const ah1 = await callRoute(adminRoutes, "patch", "/rooms/:id/availability", {
      params: { id: roomId }, body: { isPaused: true }, user: { id: "admin1" },
    });
    assert.strictEqual(ah1.statusCode, 200);
    assert.strictEqual(db.rooms[0].adminHidden, true);
    assert.strictEqual(db.rooms[0].isPaused, false, "admin hide does not touch landlord pause flag");
    assert.strictEqual(db.rooms[0].isAvailable, true, "admin hide does not mark room occupied");
    assert.strictEqual(await pubCount(), 0, "admin-hidden room not in browse");
    const applyAdminHidden = await callRoute(tenantRoutes, "post", "/apply-booking/:roomId", {
      params: { roomId }, user: { id: "tenant1" },
    });
    assert.strictEqual(applyAdminHidden.statusCode, 404);

    // Landlord pause + admin unhide -> still paused by landlord
    await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: roomId }, body: { isPaused: true }, user: { id: "owner1" },
    });
    await callRoute(adminRoutes, "patch", "/rooms/:id/availability", {
      params: { id: roomId }, body: { isPaused: false }, user: { id: "admin1" },
    });
    assert.strictEqual(await pubCount(), 0, "admin unhide does not override landlord pause");
    await callRoute(landlordRoutes, "patch", "/rooms/:id/pause", {
      params: { id: roomId }, body: { isPaused: false }, user: { id: "owner1" },
    });
    assert.strictEqual(await pubCount(), 1);
  });

  await test("Admin overview roomStats uses real active tenancies, not isAvailable/paused flags", async () => {
    seed("users", [
      { _id: "owner1", firstName: "O", lastName: "L", role: "landlord" },
      { _id: "tenant1", firstName: "T", lastName: "One", role: "tenant" },
      { _id: "admin1", firstName: "A", lastName: "D", role: "admin" },
    ]);
    seed("rooms", [
      { _id: "rOcc", title: "Occupied", price: 10000, isAvailable: false, owner: "owner1" },
      { _id: "rPaused", title: "Paused", price: 10000, isAvailable: true, isPaused: true, owner: "owner1" },
      { _id: "rHidden", title: "Admin hidden", price: 10000, isAvailable: true, adminHidden: true, owner: "owner1" },
      { _id: "rFree", title: "Free", price: 10000, isAvailable: true, isPaused: false, owner: "owner1" },
    ]);
    seed("bookings", [
      { _id: "bOcc", room: "rOcc", tenant: "tenant1", status: "Paid" },
      { _id: "bEnded", room: "rFree", tenant: "tenant1", status: "Paid", moveOut: { endedAt: new Date("2026-12-01"), moveOutDate: new Date("2026-12-01") } },
    ]);
    seed("visits", []);

    const res = await callRoute(adminRoutes, "get", "/overview", { user: { id: "admin1" } });
    assert.strictEqual(res.statusCode, 200);
    const rs = res.body.rooms;
    assert.strictEqual(rs.total, 4);
    assert.strictEqual(rs.occupied, 1);
    assert.strictEqual(rs.booked, 1, "booked alias equals occupied, not all unavailable/paused rooms");
    assert.strictEqual(rs.paused, 2, "landlord-paused + admin-hidden counted as paused, not booked");
    assert.strictEqual(rs.available, 1, "only vacant unpaused room counted available");

    const roomsRes = await callRoute(adminRoutes, "get", "/rooms", { user: { id: "admin1" } });
    assert(Array.isArray(roomsRes.body));
    const rOcc = roomsRes.body.find((r) => r._id === "rOcc");
    const rPaused = roomsRes.body.find((r) => r._id === "rPaused");
    assert(rOcc.activeBooking, "occupied room includes activeBooking");
    assert.strictEqual(rPaused.activeBooking, null, "paused room has no activeBooking");
  });

  await test("reconcileRooms dry-run & apply convert legacy hidden rooms and close stale open applications on occupied rooms", async () => {
    seed("users", [
      { _id: "owner1", firstName: "O", lastName: "L" },
      { _id: "tenant1", firstName: "T", lastName: "One" },
      { _id: "tenant2", firstName: "T", lastName: "Two" },
    ]);
    seed("rooms", [
      { _id: "recOcc", title: "Legacy occupied", price: 10000, isAvailable: false, isPaused: false, owner: "owner1" },
      { _id: "recLegacyHidden", title: "Legacy hidden", price: 10000, isAvailable: false, isPaused: false, owner: "owner1" },
      { _id: "recNormal", title: "Normal listed", price: 10000, isAvailable: true, owner: "owner1" },
      { _id: "recEnded", title: "Ended tenancy but still hidden", price: 10000, isAvailable: false, owner: "owner1" },
    ]);
    seed("bookings", [
      { _id: "recB1", room: "recOcc", tenant: "tenant1", status: "Paid" },
      { _id: "recB2", room: "recOcc", tenant: "tenant2", status: "Approved" },
      { _id: "recB3", room: "recEnded", tenant: "tenant1", status: "Paid", moveOut: { endedAt: new Date("2026-11-01") } },
    ]);
    seed("visits", []);

    const dry = await reconcileRooms({ dryRun: true });
    assert.strictEqual(dry.legacyHiddenConvertedToPaused, 2, "recLegacyHidden + recEnded converted to paused");
    assert.strictEqual(dry.competingBookingsClosed, 1);
    // Dry run leaves DB untouched
    assert.strictEqual(db.rooms.find((r) => r._id === "recLegacyHidden").isAvailable, false);
    assert.strictEqual(db.bookings.find((b) => b._id === "recB2").status, "Approved");

    const live = await reconcileRooms({ dryRun: false });
    assert.strictEqual(live.occupied, 1);
    assert.strictEqual(live.roomsUpdated, 3);
    assert.strictEqual(live.competingBookingsClosed, 1);

    assert.strictEqual(db.rooms.find((r) => r._id === "recOcc").isAvailable, false);
    assert.strictEqual(db.rooms.find((r) => r._id === "recOcc").isPaused, false);
    assert.strictEqual(db.bookings.find((b) => b._id === "recB2").status, "Cancelled");
    assert.strictEqual(db.bookings.find((b) => b._id === "recB2").closeReason, "room_booked");
    assert.strictEqual(db.bookings.find((b) => b._id === "recB1").status, "Paid");

    const lh = db.rooms.find((r) => r._id === "recLegacyHidden");
    assert.strictEqual(lh.isAvailable, true);
    assert.strictEqual(lh.isPaused, true);

    const ended = db.rooms.find((r) => r._id === "recEnded");
    assert.strictEqual(ended.isAvailable, true);
    assert.strictEqual(ended.isPaused, true);

    const normal = db.rooms.find((r) => r._id === "recNormal");
    assert.strictEqual(normal.isAvailable, true);
    assert.strictEqual(normal.isPaused, false);
  });

  console.log(`\nAll ${passed} tests passed.`);
  process.exit(0);
})().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
