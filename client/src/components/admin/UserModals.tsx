import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { adminApi } from '../../services/admin.service'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Modal } from '../ui/Modal'
import { toast } from '../../store/toast.store'

const errorMessage = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { message?: string } } })?.response?.data?.message ?? fallback

/** Mount only while open, so the fields (the password above all) are dropped on close. */
export function AddUserModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const mutation = useMutation({
    mutationFn: () => adminApi.createUser({ name, email, password }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] })
      void qc.invalidateQueries({ queryKey: ['admin-stats'] })
      toast.success('User added')
      onClose()
    },
    onError: (e) => toast.error(errorMessage(e, 'Failed to add user')),
  })
  const submit = (e: FormEvent) => { e.preventDefault(); mutation.mutate() }

  return (
    <Modal open onClose={onClose} title="Add user">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Name" required value={name} onChange={(e) => setName(e.target.value)} />
        <Input label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Input
          label="Password" type="password" autoComplete="new-password" required minLength={8}
          hint="At least 8 characters. Share it with the user securely."
          value={password} onChange={(e) => setPassword(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={mutation.isPending}>Add user</Button>
        </div>
      </form>
    </Modal>
  )
}

export function ResetPasswordModal({ userId, email, onClose }: { userId: string; email: string; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const mutation = useMutation({
    mutationFn: () => adminApi.resetUserPassword(userId, password),
    onSuccess: () => {
      toast.success('Password reset — their sessions were revoked')
      onClose()
    },
    onError: (e) => toast.error(errorMessage(e, 'Failed to reset password')),
  })
  const submit = (e: FormEvent) => { e.preventDefault(); mutation.mutate() }

  return (
    <Modal open onClose={onClose} title={`Reset password for ${email}`}>
      <form onSubmit={submit} className="space-y-4">
        <Input
          label="New password" type="password" autoComplete="new-password" required minLength={8}
          hint="They are signed out everywhere. Passkey-only accounts get password sign-in back."
          value={password} onChange={(e) => setPassword(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={mutation.isPending}>Reset password</Button>
        </div>
      </form>
    </Modal>
  )
}
