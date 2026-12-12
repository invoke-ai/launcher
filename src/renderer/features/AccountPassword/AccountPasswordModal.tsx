import {
  Box,
  Button,
  Flex,
  FormControl,
  FormErrorMessage,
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
  Select,
  Spinner,
  Text,
} from '@invoke-ai/ui-library';
import type { ChangeEvent, FormEvent } from 'react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { PiEyeBold, PiEyeSlashBold } from 'react-icons/pi';

import { emitter } from '@/renderer/services/ipc';
import type { InvokeAccount } from '@/shared/types';

type Props = {
  isOpen: boolean;
  onClose: () => void;
  installDir: string;
};

type LoadState =
  | { type: 'loading' }
  | { type: 'loaded'; accounts: InvokeAccount[] }
  | { type: 'not-supported'; message: string }
  | { type: 'error'; message: string };

const GENERIC_ERROR = 'Something went wrong. Please try again.';

const accountLabel = (account: InvokeAccount) =>
  `${account.email}${account.is_admin ? ' (admin)' : ''}${account.is_active ? '' : ' (inactive)'}`;

export const AccountPasswordModal = memo(({ isOpen, onClose, installDir }: Props) => {
  const [loadState, setLoadState] = useState<LoadState>({ type: 'loading' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const reset = useCallback(() => {
    setEmail('');
    setPassword('');
    setConfirm('');
    setIsPasswordVisible(false);
    setFeedback(null);
  }, []);

  const togglePasswordVisible = useCallback(() => setIsPasswordVisible((v) => !v), []);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let cancelled = false;
    reset();
    setLoadState({ type: 'loading' });
    emitter
      .invoke('accounts:list', installDir)
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (result.ok) {
          setLoadState({ type: 'loaded', accounts: result.value });
          if (result.value.length === 1) {
            setEmail(result.value[0]!.email);
          }
        } else if (result.reason === 'not-supported') {
          setLoadState({ type: 'not-supported', message: result.message });
        } else {
          setLoadState({ type: 'error', message: result.message });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadState({ type: 'error', message: GENERIC_ERROR });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, installDir, reset]);

  const handleClose = useCallback(() => {
    reset();
    onClose();
  }, [reset, onClose]);

  const onChangeEmail = useCallback((e: ChangeEvent<HTMLSelectElement>) => {
    setEmail(e.target.value);
    setFeedback(null);
  }, []);
  const onChangePassword = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    setPassword(e.target.value);
    setFeedback(null);
  }, []);
  const onChangeConfirm = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    setConfirm(e.target.value);
    setFeedback(null);
  }, []);

  const mismatch = confirm.length > 0 && password !== confirm;
  const canSubmit = email !== '' && password !== '' && password === confirm && !isSaving;

  const submit = useCallback(async () => {
    setIsSaving(true);
    setFeedback(null);
    try {
      const result = await emitter.invoke('accounts:set-password', installDir, email, password);
      if (result.ok) {
        setPassword('');
        setConfirm('');
        setFeedback({ type: 'success', message: 'Password updated. Use it the next time you sign in.' });
      } else {
        setFeedback({ type: 'error', message: result.message });
      }
    } catch {
      setFeedback({ type: 'error', message: GENERIC_ERROR });
    } finally {
      setIsSaving(false);
    }
  }, [installDir, email, password]);

  const onSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (canSubmit) {
        submit();
      }
    },
    [canSubmit, submit]
  );

  const selectedAccount = loadState.type === 'loaded' ? loadState.accounts.find((a) => a.email === email) : undefined;

  // The content only exists after loading, so initialFocusRef cannot be used: focus once the accounts are shown.
  const loaded = loadState.type === 'loaded' && loadState.accounts.length > 0;
  useEffect(() => {
    if (loaded) {
      (email ? passwordRef : selectRef).current?.focus();
    }
    // Only on first display of the form; later changes of `email` must not steal focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  return (
    <Modal isOpen={isOpen} onClose={handleClose} isCentered>
      <ModalOverlay bg="transparent" backdropFilter="auto" backdropBlur="32px">
        <Box position="absolute" inset={0} bg="base.900" opacity={0.7} />
      </ModalOverlay>
      <ModalContent as="form" onSubmit={onSubmit}>
        <ModalHeader>Reset password</ModalHeader>
        <ModalCloseButton />
        <ModalBody as={Flex} flexDir="column" gap={4} w="full" minH={32} overflowY="auto">
          {loadState.type === 'loading' && (
            <Flex flex={1} alignItems="center" justifyContent="center">
              <Spinner />
            </Flex>
          )}
          {loadState.type === 'not-supported' && <Text>{loadState.message}</Text>}
          {loadState.type === 'error' && <Text color="error.300">{loadState.message}</Text>}
          {loadState.type === 'loaded' && loadState.accounts.length === 0 && (
            <Text>
              No accounts found. Accounts exist only in multiuser mode; Invoke asks for the administrator account on its
              first launch in that mode.
            </Text>
          )}
          {loadState.type === 'loaded' && loadState.accounts.length > 0 && (
            <>
              <FormControl flexDir="column" alignItems="stretch" gap={1}>
                <FormLabel>Account</FormLabel>
                <Select ref={selectRef} placeholder="Select an account" value={email} onChange={onChangeEmail}>
                  {loadState.accounts.map((account) => (
                    <option key={account.id} value={account.email}>
                      {accountLabel(account)}
                    </option>
                  ))}
                </Select>
              </FormControl>
              {selectedAccount && !selectedAccount.is_active && (
                <Text fontSize="sm">
                  This account is deactivated. An administrator must turn Active back on under Users before it can sign
                  in.
                </Text>
              )}
              <FormControl flexDir="column" alignItems="stretch" gap={1}>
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
                      onClick={togglePasswordVisible}
                    />
                  </InputRightElement>
                </InputGroup>
              </FormControl>
              <FormControl isInvalid={mismatch} flexDir="column" alignItems="stretch" gap={1}>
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
          <Button variant="ghost" onClick={handleClose}>
            Close
          </Button>
          {loadState.type === 'loaded' && loadState.accounts.length > 0 && (
            <Button type="submit" colorScheme="invokeYellow" isDisabled={!canSubmit} isLoading={isSaving}>
              Set password
            </Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
});
AccountPasswordModal.displayName = 'AccountPasswordModal';
