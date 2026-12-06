
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { defineSecret } = require("firebase-functions/params");

const REVENUECAT_SECRET_API_KEY =
  defineSecret("REVENUECAT_SECRET_API_KEY");

initializeApp();

const db = getFirestore();

const TRIAL_DAYS = 14;
const DAY_IN_MS = 24 * 60 * 60 * 1000;

// Postojeći testni nalozi – izuzeti od probnog perioda.
const EXEMPT_UIDS = [
  "r1D0EHrc1ccocp5NxxoIj6412BJ2",
  "tdzmcSgglsZI4H66V5Bdr6HHJMu2",
  "3nOATRgsgRRRbVnrmfJ2hheD8dX2"
];

exports.startOrGetTrial = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "Morate biti prijavljeni."
    );
  }

  const uid = request.auth.uid;

  // Postojeći testni nalozi nemaju probni period.
  if (EXEMPT_UIDS.includes(uid)) {
    return {
      status: "exempt",
      trialStartedAt: null,
      trialEndsAt: null
    };
  }

  try {
    // Datum registracije uzima se direktno od Firebase servera.
    const user = await getAuth().getUser(uid);
    const registrationTime = Date.parse(
      user.metadata.creationTime
    );

    if (!Number.isFinite(registrationTime)) {
      throw new HttpsError(
        "failed-precondition",
        "Nije moguće proveriti datum registracije."
      );
    }

    const trialStartedAt = Timestamp.fromMillis(
      registrationTime
    );

    const trialEndsAt = Timestamp.fromMillis(
      registrationTime + TRIAL_DAYS * DAY_IN_MS
    );

    const trialRef = db.collection("userTrials").doc(uid);

    const result = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(trialRef);

      if (snapshot.exists) {
        const data = snapshot.data();

        if (
          data.uid !== uid ||
          !(data.trialStartedAt instanceof Timestamp) ||
          !(data.trialEndsAt instanceof Timestamp)
        ) {
          throw new HttpsError(
            "failed-precondition",
            "Podaci o probnom periodu nisu ispravni."
          );
        }

        return data;
      }

      const trialData = {
        uid: uid,
        trialStartedAt: trialStartedAt,
        trialEndsAt: trialEndsAt,
        status: "trial",
        createdAt: Timestamp.now()
      };

      transaction.create(trialRef, trialData);

      return trialData;
    });

    const now = Timestamp.now();

    return {
      status: now.toMillis() < result.trialEndsAt.toMillis()
        ? "trial"
        : "expired",
      trialStartedAt: result.trialStartedAt.toMillis(),
      trialEndsAt: result.trialEndsAt.toMillis()
    };

  } catch (error) {
    if (error instanceof HttpsError) {
      throw error;
    }

    throw new HttpsError(
      "internal",
      "Greška pri proveri probnog perioda."
    );
  }
});
exports.deleteGenieAccount = onCall(
  {
  region: "europe-west1",
  secrets: [REVENUECAT_SECRET_API_KEY]
},
  async (request) => {
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Morate biti prijavljeni."
      );
    }

    const uid = request.auth.uid;

    // Zaštita postojećih testnih naloga.
    if (EXEMPT_UIDS.includes(uid)) {
      throw new HttpsError(
        "failed-precondition",
        "Ovaj testni nalog je zaštićen od brisanja."
      );
    }

    // Zahtev mora doći iz nedavno potvrđene prijave.
    const authTime = Number(request.auth.token.auth_time);
    const now = Math.floor(Date.now() / 1000);

    if (
      !Number.isFinite(authTime) ||
      now - authTime > 300 ||
      now - authTime < 0
    ) {
      throw new HttpsError(
        "failed-precondition",
        "Potrebna je nova potvrda prijave."
      );
    }

    try {
      const auth = getAuth();
      const user = await auth.getUser(uid);
      const email = String(user.email || "")
        .trim()
        .toLowerCase();

      // Prvo tražimo brisanje korisnika u RevenueCat-u.
      const rcResponse = await fetch(
        "https://api.revenuecat.com/v1/subscribers/" +
          encodeURIComponent(uid),
        {
          method: "DELETE",
          headers: {
            Authorization:
              "Bearer " + REVENUECAT_SECRET_API_KEY.value()
          }
        }
      );

      // 404 znači da korisnik već ne postoji u RevenueCat-u.
      if (!rcResponse.ok && rcResponse.status !== 404) {
        throw new Error(
          "RevenueCat brisanje nije uspelo: " +
          rcResponse.status
        );
      }

      // Prikupljamo sve dokumente povezane sa korisnikom.
      const documents = new Map();

      async function collectDocuments(
        collectionName,
        field,
        value
      ) {
        if (!value) return;

        const snapshot = await db
          .collection(collectionName)
          .where(field, "==", value)
          .get();

        snapshot.docs.forEach((item) => {
          documents.set(item.ref.path, item.ref);
        });
      }

      // Direktni korisnički dokumenti.
      documents.set(
        `users/${uid}`,
        db.collection("users").doc(uid)
      );

      documents.set(
        `trials/${uid}`,
        db.collection("trials").doc(uid)
      );

      documents.set(
        `userTrials/${uid}`,
        db.collection("userTrials").doc(uid)
      );

      // Veze, poruke i obračuni.
      for (const collectionName of [
        "connections",
        "messages",
        "salaryRecords"
      ]) {
        await collectDocuments(
          collectionName,
          "workerUid",
          uid
        );

        await collectDocuments(
          collectionName,
          "employerUid",
          uid
        );
      }

      // Zahtevi za povezivanje.
      await collectDocuments(
        "connectionRequests",
        "employerUid",
        uid
      );

      await collectDocuments(
        "connectionRequests",
        "workerUid",
        uid
      );

      if (email) {
        await collectDocuments(
          "connectionRequests",
          "workerEmail",
          email
        );
      }

      // Brisanje u manjim paketima.
      const refs = Array.from(documents.values());

      for (let i = 0; i < refs.length; i += 400) {
        const batch = db.batch();

        refs.slice(i, i + 400).forEach((ref) => {
          batch.delete(ref);
        });

        await batch.commit();
      }

      // Firebase nalog brišemo poslednji.
      await auth.deleteUser(uid);

      return {
        success: true
      };

    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }

      console.error(
        "deleteGenieAccount failed:",
        error
      );

      throw new HttpsError(
        "internal",
        "Brisanje nije završeno. Pokušajte ponovo ili kontaktirajte podršku."
      );
    }
  }
);
