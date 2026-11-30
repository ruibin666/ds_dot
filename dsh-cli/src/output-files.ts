import { createFileDelivery } from '@personal-agent/dsh-personal-agent/delivery/files'
import { attachmentService } from './gateway-attachments.ts'
export const { publishOutput, publishFileBytes } = createFileDelivery(attachmentService.upload)
