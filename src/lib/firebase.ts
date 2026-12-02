import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { doc, getDocFromServer, getFirestore } from "firebase/firestore";
import firebaseConfig from "../../firebase-applet-config.json";

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, (firebaseConfig as any).firestoreDatabaseId);
export const auth = getAuth(app);

export interface TruckDoc { id?: string; [key: string]: any; }
export interface RitaseDoc { id?: string; [key: string]: any; }
export interface MasterStatusDoc { id?: string; [key: string]: any; }
export interface MasterJenisTruckDoc { id?: string; [key: string]: any; }
export interface MasterJenisProdukDoc { id?: string; [key: string]: any; }
export interface UserDoc { id?: string; [key: string]: any; }
export interface RepoDoc { id?: string; [key: string]: any; }

export async function loginWithCredentials(..._args: any[]) { return null; }
export async function logoutUser(..._args: any[]) { return null; }

async function testConnection() {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
    }
  }
}
testConnection();
