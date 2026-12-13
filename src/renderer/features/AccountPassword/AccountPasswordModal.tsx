import {
  Box,
  Button,
  Flex,
  FormControl,
  FormErrorMessage,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  InputGroup,
  InputRightElement,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Spinner,
  Text,
} from '@invoke-ai/ui-library';
import type { ChangeEvent, FormEvent } from 'react';
import { memo, useCallback, useEffect, useReducer, useRef } from 'react';
import { PiEyeBold, PiEyeSlashBold } from 'react-icons/pi';

import { Strong } from '@/renderer/common/Strong';
import {
  canSubmit,
  findListedAccount,
  GENERIC_ERROR_RESULT,
  initialState,
  reducer,
} from '@/renderer/features/AccountPassword/state';
import { emitter } from '@/renderer/services/ipc';
import type { InvokeAccount } from '@/shared/types';

type Props = {
  isOpen: boolean;
  onClose: () => void;
  installDir: string;
};

const accountLabel = (account: InvokeAccount) =>
  `${account.is_admin ? 'admin' : 'user'}${account.is_active ? '' : ', inactive'}`;

const DATALIST_ID = 'account-password-emails';

export const AccountPasswordModal = memo(({ isOpen, onClose, installDir }: Props) => {
  const [state, dispatch] = useReducer(reducer, initialState);
  // Tags each open, so a result of a request from an earlier open is recognized and ignored by the reducer.
  const openCountRef = useRef(0);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const session = ++openCountRef.current;
    dispatch({ type: 'open', session });
    emitter
      .invoke('accounts:list', installDir)
      .catch(() => GENERIC_ERROR_RESULT)
      .then((result) => dispatch({ type: 'list-done', session, result }));
    return () => {
      dispatch({ type: 'close' });
    };
  }, [isOpen, installDir]);

  const { load, email, password, confirm, isPasswordVisible, isSaving, feedback } = state;
  const isLoaded = load.type === 'loaded';

  const onChangeEmail = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => dispatch({ type: 'edit', field: 'email', value: e.target.value }),
    []
  );
  const onChangePassword = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => dispatch({ type: 'edit', field: 'password', value: e.target.value }),
    []
  );
  const onChangeConfirm = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => dispatch({ type: 'edit', field: 'confirm', value: e.target.value }),
    []
  );
  const togglePasswordVisible = useCallback(() => dispatch({ type: 'toggle-visible' }), []);

  const mismatch = confirm.length > 0 && password !== confirm;
  const submittable = canSubmit(state);

  const submit = useCallback(async () => {
    const session = state.session;
    if (load.type !== 'loaded') {
      return;
    }
    dispatch({ type: 'save-start', session });
    const result = await emitter
      .invoke('accounts:set-password', installDir, email.trim(), password, load.installation.databaseId)
      .catch(() => GENERIC_ERROR_RESULT);
    dispatch({ type: 'save-done', session, result });
  }, [installDir, email, password, state.session, load]);

  const onSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (submittable) {
        submit();
      }
    },
    [submittable, submit]
  );

  const listedAccount = findListedAccount(state);
  const accounts = load.type === 'loaded' ? load.accounts : [];

  // The form only exists after loading, so initialFocusRef cannot be used: focus once it is shown.
  useEffect(() => {
    if (isLoaded) {
      (emailRef.current?.value ? passwordRef : emailRef).current?.focus();
    }
  }, [isLoaded]);

  return (
    <Modal isOpen={isOpen} onClose={onClose} isCentered closeOnOverlayClick={!isSaving} closeOnEsc={!isSaving}>
      <ModalOverlay bg="transparent" backdropFilter="auto" backdropBlur="32px">
        <Box position="absolute" inset={0} bg="base.900" opacity={0.7} />
      </ModalOverlay>
      <ModalContent as="form" onSubmit={onSubmit}>
        <ModalHeader>Reset password</ModalHeader>
        <ModalCloseButton isDisabled={isSaving} />
        <ModalBody as={Flex} flexDir="column" gap={4} w="full" minH={32} overflowY="auto">
          {load.type === 'loading' && (
            <Flex flex={1} alignItems="center" justifyContent="center">
              <Spinner />
            </Flex>
          )}
          {load.type === 'not-supported' && <Text>{load.message}</Text>}
          {load.type === 'error' && <Text color="error.300">{load.message}</Text>}
          {load.type === 'loaded' && (
            <>
              <Text fontSize="md">
                Accounts of the installation at <Strong>{load.installation.root}</Strong>
              </Text>
              <Text fontSize="sm" color="base.300">
                Database: <Strong>{load.installation.database}</Strong>
                {load.installation.databaseSetBy && ` (set by ${load.installation.databaseSetBy} in the environment)`}
              </Text>
              {!load.installation.isInstallDir && (
                <Text fontSize="sm" color="warning.300">
                  The environment sets INVOKEAI_ROOT, so Invoke and this dialog use that folder rather than the
                  installation folder <Strong>{installDir}</Strong>.
                </Text>
              )}
              {accounts.length === 0 && (
                <Text>
                  No accounts found. Accounts exist only in multiuser mode; Invoke asks for the administrator account on
                  its first launch in that mode.
                </Text>
              )}
              <FormControl isDisabled={isSaving} flexDir="column" alignItems="stretch" gap={1}>
                <FormLabel>Account email</FormLabel>
                <Input
                  ref={emailRef}
                  type="text"
                  inputMode="email"
                  spellCheck={false}
                  autoCapitalize="off"
                  list={DATALIST_ID}
                  autoComplete="off"
                  value={email}
                  onChange={onChangeEmail}
                />
                <datalist id={DATALIST_ID}>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.email} label={accountLabel(account)} />
                  ))}
                </datalist>
                {listedAccount && !listedAccount.is_active && (
                  <FormHelperText>
                    This account is deactivated. An administrator must turn Active back on under Users before it can
                    sign in.
                  </FormHelperText>
                )}
              </FormControl>
              <FormControl isDisabled={isSaving} flexDir="column" alignItems="stretch" gap={1}>
                <FormLabel>New password</FormLabel>
                <InputGroup>
                  <Input
                    ref={passwordRef}
                    type={isPasswordVisible ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={onChangePassword}
                    pe={10}
                  />
                  <InputRightElement>
                    <IconButton
                      aria-label={isPasswordVisible ? 'Hide password' : 'Show password'}
                      tooltip={isPasswordVisible ? 'Hide password' : 'Show password'}
                      aria-pressed={isPasswordVisible}
                      icon={isPasswordVisible ? <PiEyeSlashBold /> : <PiEyeBold />}
                      variant="link"
                      size="sm"
                      isDisabled={isSaving}
                      onClick={togglePasswordVisible}
                    />
                  </InputRightElement>
                </InputGroup>
              </FormControl>
              <FormControl isDisabled={isSaving} isInvalid={mismatch} flexDir="column" alignItems="stretch" gap={1}>
                <FormLabel>Confirm password</FormLabel>
                <Input
                  type={isPasswordVisible ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirm}
                  onChange={onChangeConfirm}
                />
                <FormErrorMessage>Passwords do not match.</FormErrorMessage>
              </FormControl>
              {feedback && (
                <Text
                  role={feedback.type === 'success' ? 'status' : 'alert'}
                  color={feedback.type === 'success' ? 'invokeGreen.300' : 'error.300'}
                >
                  {feedback.message}
                </Text>
              )}
            </>
          )}
        </ModalBody>
        <ModalFooter gap={2}>
          <Button variant="ghost" onClick={onClose} isDisabled={isSaving}>
            Close
          </Button>
          {isLoaded && (
            <Button type="submit" colorScheme="invokeYellow" isDisabled={!submittable} isLoading={isSaving}>
              Set password
            </Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
});
AccountPasswordModal.displayName = 'AccountPasswordModal';
