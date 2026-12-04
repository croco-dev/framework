import {
  createClerkOperationProblem,
  isClerkResourceNotFoundError,
} from "./problems/ClerkProblems";

const CLERK_OPERATION_KIND = {
  "organizations.createOrganization": "write",
  "organizations.createOrganizationInvitation": "write",
  "organizations.createOrganizationMembership": "write",
  "organizations.deleteOrganization": "write",
  "organizations.deleteOrganizationMembership": "write",
  "organizations.getOrganization": "read",
  "organizations.getOrganizationInvitationList": "read",
  "organizations.getOrganizationList": "read",
  "organizations.getOrganizationMembershipList": "read",
  "organizations.revokeOrganizationInvitation": "write",
  "organizations.updateOrganization": "write",
  "organizations.updateOrganizationMembership": "write",
  "sessions.getSession": "read",
  "sessions.getSessionList": "read",
  "sessions.revokeSession": "write",
  "users.banUser": "write",
  "users.createUser": "write",
  "users.deleteUser": "write",
  "users.getUser": "read",
  "users.getUserList": "read",
  "users.unbanUser": "write",
  "users.updateUser": "write",
  "users.updateUserMetadata": "write",
} as const;

type ClerkOperation = keyof typeof CLERK_OPERATION_KIND;

export async function executeClerkOperation<T>(
  operation: ClerkOperation,
  execute: () => Promise<T>,
): Promise<T> {
  try {
    return await execute();
  } catch (error: unknown) {
    throw createClerkOperationProblem(error, operation, CLERK_OPERATION_KIND[operation] === "read");
  }
}

export async function executeClerkLookup<T>(
  operation: ClerkOperation,
  execute: () => Promise<T>,
  options: { allowNotFoundMessage?: boolean } = {},
): Promise<T | null> {
  try {
    return await execute();
  } catch (error: unknown) {
    if (isClerkResourceNotFoundError(error, options.allowNotFoundMessage)) {
      return null;
    }

    throw createClerkOperationProblem(error, operation, CLERK_OPERATION_KIND[operation] === "read");
  }
}
