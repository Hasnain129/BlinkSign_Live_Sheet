import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// CRITICAL: Always pass the explicit firestoreDatabaseId from firebase-applet-config.json
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function extractFirestoreErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const rawMsg = error.message || '';
    const lowerRaw = rawMsg.toLowerCase();
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';

    if (lowerRaw.includes('auth/unauthorized-domain')) {
      return `Domain "${host}" is not authorized in Firebase Authentication. Add "${host}" under Firebase Console → Authentication → Settings → Authorized domains for project gen-lang-client-0459883385.`;
    }
    if (lowerRaw.includes('auth/popup-blocked')) {
      return 'Browser blocked the authorization popup. Allow popups for this site and double-click the Comments cell again.';
    }
    if (lowerRaw.includes('auth/network-request-failed')) {
      return 'Network error connecting to Firebase. Check your connection and try again.';
    }

    try {
      const parsed = JSON.parse(rawMsg) as Partial<FirestoreErrorInfo>;
      if (parsed.error) {
        if (parsed.error.toLowerCase().includes('quota exceeded')) {
          return 'Database daily quota exceeded. It resets at midnight Pacific time.';
        }
        if (parsed.error.toLowerCase().includes('missing or insufficient permissions')) {
          return 'You do not have permission to access saved comments for this workspace.';
        }
        return parsed.error;
      }
    } catch {
      // Fall through to plain message
    }
    return rawMsg;
  }
  return 'Unexpected database error.';
}

let connectionTested = false;

export async function testFirestoreConnection(): Promise<boolean> {
  if (connectionTested) return true;
  connectionTested = true;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return false;
    }
    // Permission denied proves the client reached live Firestore successfully
    return true;
  }
}

void testFirestoreConnection();
