// The attachments sheet has one title and one close control.
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('../../src/api/attachments', () => ({
  attachmentsApi: { list: jest.fn().mockResolvedValue({ attachments: [] }), remove: jest.fn() },
}));
jest.mock('../../src/ui/Sheet', () => ({ ...jest.requireActual('../../src/ui/Sheet'),
  ModalFrame: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { AttachmentSheet } from '../../src/components/AttachmentSheet';
import { ThemeProvider } from '../../src/theme/ThemeContext';

it('shows one Attachments header and one close button that closes it', async () => {
  const onClose = jest.fn();
  const ui = render(
    <ThemeProvider statusBar={false}>
      <AttachmentSheet visible sessionName="main" selected={[]} onSelectedChange={jest.fn()} onClose={onClose} />
    </ThemeProvider>,
  );
  await waitFor(() => expect(ui.getAllByText('Attachments')).toHaveLength(1));
  expect(ui.getAllByLabelText('Close attachments')).toHaveLength(1);
  fireEvent.press(ui.getByLabelText('Close attachments'));
  expect(onClose).toHaveBeenCalled();
});
