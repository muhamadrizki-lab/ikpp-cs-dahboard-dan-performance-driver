import { collection, doc, getDoc, getDocs, setDoc, deleteDoc } from "firebase/firestore";
import { db, auth } from "./firebase";
import { UserAccount } from "../types";

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
    },
    operationType,
    path
  };
  console.error("Firestore Error:", JSON.stringify(errInfo));
}

export async function syncUserToFirestore(user: UserAccount): Promise<void> {
  const path = `users/${user.id}`;
  try {
    await setDoc(doc(db, "users", user.id), {
      ...user,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchUsersFromFirestore(): Promise<UserAccount[]> {
  const path = "users";
  try {
    const querySnapshot = await getDocs(collection(db, "users"));
    const users: UserAccount[] = [];
    querySnapshot.forEach((d) => {
      users.push(d.data() as UserAccount);
    });
    return users;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return [];
  }
}

export async function saveCacheToFirestore(key: string, payload: any): Promise<void> {
  const path = `app_cache/${key}`;
  try {
    await setDoc(doc(db, "app_cache", key), {
      id: key,
      key,
      payload: JSON.stringify(payload),
      timestamp: Date.now(),
      updatedAt: new Date().toISOString()
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function getCacheFromFirestore(key: string): Promise<any | null> {
  const path = `app_cache/${key}`;
  try {
    const dSnap = await getDoc(doc(db, "app_cache", key));
    if (dSnap.exists()) {
      const data = dSnap.data();
      if (data && data.payload) {
        return JSON.parse(data.payload);
      }
    }
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return null;
  }
}
