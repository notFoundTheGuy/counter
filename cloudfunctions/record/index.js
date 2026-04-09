// 云函数入口文件
const cloud = require('wx-server-sdk')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

const db = cloud.database()
const _ = db.command

const ROOM_ID_REG = /^[a-zA-Z0-9_-]{6,64}$/

const isValidRoomId = roomId => ROOM_ID_REG.test(String(roomId || '').trim())

const normalizeAmount = value => {
  const amount = Number(value)
  if (!Number.isInteger(amount) || amount <= 0) {
    return null
  }
  return amount
}

const normalizeReceivers = receivers => {
  if (!Array.isArray(receivers) || receivers.length === 0) {
    return null
  }
  const mergedMap = new Map()
  for (const receiver of receivers) {
    const userId = String((receiver && receiver.userId) || '').trim()
    const amount = normalizeAmount(receiver && receiver.amount)
    if (!userId || amount === null) {
      return null
    }
    const current = mergedMap.get(userId) || 0
    mergedMap.set(userId, current + amount)
  }
  return Array.from(mergedMap.entries()).map(([userId, amount]) => ({
    userId,
    amount
  }))
}

const enrichReceivers = (receivers, members) => {
  const memberMap = new Map((members || []).map(member => [member.userId, member]))
  return (receivers || []).map(receiver => ({
    ...receiver,
    nickName: (memberMap.get(receiver.userId) && memberMap.get(receiver.userId).nickName) || receiver.nickName || '未知'
  }))
}

const buildMemberScoreMap = members => {
  const scoreMap = new Map()
  ;(members || []).forEach(member => {
    scoreMap.set(member.userId, Number(member.score) || 0)
  })
  return scoreMap
}

const applyScoreChange = (members, payerId, receivers, reverse = false) => {
  const memberMap = new Map((members || []).map(member => [member.userId, member]))
  if (!memberMap.has(payerId)) {
    return null
  }
  let totalAmount = 0
  const receiverAmountMap = new Map()
  for (const receiver of receivers || []) {
    if (!memberMap.has(receiver.userId)) {
      return null
    }
    const amount = normalizeAmount(receiver.amount)
    if (amount === null) {
      return null
    }
    totalAmount += amount
    receiverAmountMap.set(receiver.userId, amount)
  }
  const direction = reverse ? 1 : -1
  return {
    totalAmount,
    members: members.map(member => {
      let nextScore = Number(member.score) || 0
      if (member.userId === payerId) {
        nextScore += direction * totalAmount
      }
      if (receiverAmountMap.has(member.userId)) {
        nextScore -= direction * receiverAmountMap.get(member.userId)
      }
      return {
        ...member,
        score: nextScore
      }
    })
  }
}

// 云函数入口函数
exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext()
  const openid = wxContext.OPENID

  const { action, roomId, payerId, receivers, remark, recordId } = event

  try {
    if (!isValidRoomId(roomId)) {
      return { success: false, message: '房间参数无效' }
    }

    switch (action) {
      case 'add':
        return await db.runTransaction(async transaction => {
          const normalizedPayerId = String(payerId || '').trim()
          const normalizedReceivers = normalizeReceivers(receivers)
          if (!normalizedPayerId || !normalizedReceivers) {
            return { success: false, message: '记账参数无效' }
          }
          if (normalizedReceivers.some(receiver => receiver.userId === normalizedPayerId)) {
            return { success: false, message: '付款人与收款人不能相同' }
          }
          const roomDoc = await transaction.collection('rooms').doc(roomId).get()
          const room = roomDoc.data
          if (!room) {
            return { success: false, message: '房间不存在或已失效' }
          }
          if (room.status !== 0) {
            return { success: false, message: '房间已结束' }
          }
          const memberIds = new Set((room.members || []).map(member => member.userId))
          if (!memberIds.has(openid)) {
            return { success: false, message: '你不在该房间内' }
          }
          if (!memberIds.has(normalizedPayerId)) {
            return { success: false, message: '付款成员不存在' }
          }
          const result = applyScoreChange(room.members || [], normalizedPayerId, normalizedReceivers)
          if (!result) {
            return { success: false, message: '收款成员不存在或分数无效' }
          }
          const recordReceivers = enrichReceivers(normalizedReceivers, room.members || [])
          const addResult = await transaction.collection('records').add({
            data: {
              roomId,
              payerId: normalizedPayerId,
              receivers: recordReceivers,
              totalAmount: result.totalAmount,
              remark: String(remark || '').trim(),
              createTime: db.serverDate()
            }
          })
          await transaction.collection('rooms').doc(roomId).update({
            data: {
              members: result.members,
              updateTime: db.serverDate()
            }
          })
          return { success: true, recordId: addResult._id }
        })

      case 'revoke':
        return await db.runTransaction(async transaction => {
          const roomDoc = await transaction.collection('rooms').doc(roomId).get()
          const room = roomDoc.data
          if (!room) {
            return { success: false, message: '房间不存在或已失效' }
          }
          if (room.status !== 0) {
            return { success: false, message: '房间已结束' }
          }
          if (room.creatorId !== openid) {
            return { success: false, message: '只有房主可以撤销记录' }
          }
          const lastRecords = await transaction.collection('records').where({ roomId }).orderBy('createTime', 'desc').limit(1).get()
          if (!lastRecords.data.length) {
            return { success: false, message: '无记录可撤销' }
          }
          const lastRecord = lastRecords.data[0]
          const result = applyScoreChange(room.members || [], lastRecord.payerId, lastRecord.receivers || [], true)
          if (!result) {
            return { success: false, message: '记录成员已变更，无法撤销' }
          }
          await transaction.collection('rooms').doc(roomId).update({
            data: {
              members: result.members,
              updateTime: db.serverDate()
            }
          })
          await transaction.collection('records').doc(lastRecord._id).remove()
          return { success: true }
        })

      case 'delete':
        return await db.runTransaction(async transaction => {
          const normalizedRecordId = String(recordId || '').trim()
          if (!normalizedRecordId) {
            return { success: false, message: '记录参数无效' }
          }
          const roomDoc = await transaction.collection('rooms').doc(roomId).get()
          const room = roomDoc.data
          if (!room) {
            return { success: false, message: '房间不存在或已失效' }
          }
          if (room.status !== 0) {
            return { success: false, message: '房间已结束' }
          }
          if (room.creatorId !== openid) {
            return { success: false, message: '只有房主可以删除记录' }
          }
          const recordDoc = await transaction.collection('records').doc(normalizedRecordId).get()
          const targetRecord = recordDoc.data
          if (!targetRecord || targetRecord.roomId !== roomId) {
            return { success: false, message: '记录不存在' }
          }
          const result = applyScoreChange(room.members || [], targetRecord.payerId, targetRecord.receivers || [], true)
          if (!result) {
            return { success: false, message: '记录成员已变更，无法删除' }
          }
          const currentScoreMap = buildMemberScoreMap(room.members || [])
          const revertedScoreMap = buildMemberScoreMap(result.members || [])
          const expectedTotalAmount = Number(targetRecord.totalAmount) || 0
          const payerCurrentScore = currentScoreMap.get(targetRecord.payerId)
          const payerRevertedScore = revertedScoreMap.get(targetRecord.payerId)
          if (typeof payerCurrentScore !== 'number' || typeof payerRevertedScore !== 'number' || payerRevertedScore - payerCurrentScore !== expectedTotalAmount) {
            return { success: false, message: '当前分数状态与流水不一致，无法删除' }
          }
          await transaction.collection('rooms').doc(roomId).update({
            data: {
              members: result.members,
              updateTime: db.serverDate()
            }
          })
          await transaction.collection('records').doc(normalizedRecordId).remove()
          return { success: true }
        })

      default:
        return { success: false, message: '未知操作' }
    }
  } catch (e) {
    console.error(e)
    return { success: false, error: e }
  }
}
