import { useEffect, useRef, useState } from 'react'
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'
import './App.css'
import BrandLogo from './BrandLogo'

type SessionStatus = 'ready' | 'exercising' | 'resting' | 'completed' | 'paused'

type PosePoint = {
  x: number
  y: number
  visibility?: number
  presence?: number
}

type NeckSetReport = {
  setNumber: number
  repetitions: number
  angles: number[]
  bestAngle: number | null
  averageAngle: number | null
  targetRepetitions: number
}

export type NeckSessionReport = {
  id: string
  patientName: string
  exercise: string
  completedAt: string
  status: 'completed' | 'incomplete'
  targetRepetitionsPerSet: number
  targetSets: number
  restSeconds: number
  totalRepetitions: number
  sets: NeckSetReport[]
  repAngles: number[]
  movementMetrics: Record<string, number | number[]>
  dataQualityNote: string
  safetyConfirmation?: {
    spaceClear: boolean
    supportStable: boolean
    cameraReady: boolean
    confirmedAt: string
  }
  patientFeedback: {
    before: { rating: number | null; label: string; comment: string }
    during: { rating: number | null; label: string; comment: string }
    postExercise?: { rating: number | null; label: string; comment: string }
  }
  aiAnalysisInput: {
    safetyConfirmation?: {
      spaceClear: boolean
      supportStable: boolean
      cameraReady: boolean
      confirmedAt: string
    }
    purpose: string
    priorityPatientFeedback: {
      beforeExercise: { rating: number | null; label: string; comment: string }
      duringExercise: { rating: number | null; label: string; comment: string }
      postExercise?: { rating: number | null; label: string; comment: string }
      interpretation: string
    }
    metrics: string[]
    instruction: string
  }
}

type Props = {
  onBack: () => void
  onComplete: (report: NeckSessionReport) => void
}

const TARGET_REPS = 5
const TARGET_SETS = 1
const REQUIRED_FRAMES = 3
const MIN_VISIBILITY = 0.45
const MIN_REP_INTERVAL_MS = 900
const REST_SETTING_KEY = 'kinetiQ.ot.restSeconds'
const REPORTS_KEY = 'kinetiQ.sessionReports'

const CONNECTIONS = [
  [7, 8], [7, 11], [8, 12], [11, 12], [11, 13], [13, 15],
  [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
]

function confidence(point: PosePoint | undefined) {
  if (!point) return 0
  const values = [point.visibility, point.presence].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value)
  )
  return values.length ? Math.max(...values) : 0
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function restSeconds() {
  const value = Number(localStorage.getItem(REST_SETTING_KEY) || 45)
  return Number.isFinite(value) ? Math.max(5, Math.min(300, value)) : 45
}

function midpoint(a: PosePoint, b: PosePoint) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function signedHeadTilt(landmarks: PosePoint[]) {
  const leftEar = landmarks[7]
  const rightEar = landmarks[8]
  if (!leftEar || !rightEar) return null

  // Use the absolute horizontal ear separation so the sign is not flipped
  // by the mirrored/front-facing webcam coordinate order. MediaPipe's
  // right-ear landmark moving downward produces a positive (right) tilt;
  // the left ear moving downward produces a negative (left) tilt.
  const horizontalSeparation = Math.abs(rightEar.x - leftEar.x)
  if (horizontalSeparation < 0.02) return null

  return Math.atan2(rightEar.y - leftEar.y, horizontalSeparation) * 180 / Math.PI
}

function headPitchProxy(landmarks: PosePoint[]) {
  const nose = landmarks[0]
  const leftEar = landmarks[7]
  const rightEar = landmarks[8]
  const leftShoulder = landmarks[11]
  const rightShoulder = landmarks[12]
  if (!nose || !leftEar || !rightEar || !leftShoulder || !rightShoulder) return null

  const earMid = midpoint(leftEar, rightEar)
  const shoulderMid = midpoint(leftShoulder, rightShoulder)
  const shoulderWidth = Math.hypot(
    rightShoulder.x - leftShoulder.x,
    rightShoulder.y - leftShoulder.y
  )
  if (shoulderWidth < 0.05) return null

  // Normalized nose displacement relative to the ear/shoulder frame.
  // This is a 2D movement proxy, not a clinical cervical angle.
  return ((nose.y - earMid.y) / shoulderWidth) * 100
}

function painLabel(score: number) {
  if (score === 0) return 'No pain'
  if (score <= 2) return 'Mild'
  if (score <= 4) return 'Moderate'
  if (score <= 7) return 'Severe'
  if (score <= 9) return 'Very severe'
  return 'Worst pain'
}

function speak(message: string) {
  if (!('speechSynthesis' in window)) return
  window.speechSynthesis.cancel()
  const utterance = new SpeechSynthesisUtterance(message)
  utterance.rate = 0.95
  window.speechSynthesis.speak(utterance)
}


function NeckSideBends({ onComplete, onBack }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)
  const statusRef = useRef<SessionStatus>('ready')
  const neutralRef = useRef<number | null>(null)
  const phaseRef = useRef<'left' | 'center-after-left' | 'right' | 'center-after-right'>('left')
  const leftPeakRef = useRef(0)
  const rightPeakRef = useRef(0)
  const frameCountRef = useRef(0)
  const historyRef = useRef<number[]>([])
  const lastRepTimeRef = useRef(0)
  const repDataRef = useRef<{ left: number; right: number }[]>([])
  const completionSentRef = useRef(false)

  const [cameraOn, setCameraOn] = useState(false)
  const [beforeFeeling, setBeforeFeeling] = useState<number | null>(null)
  const [beforeComment, setBeforeComment] = useState('')
  const [workflowStage, setWorkflowStage] = useState<'pre' | 'safety' | 'exercise' | 'post'>('pre')
  const [safetyChecks, setSafetyChecks] = useState([false, false, false])
  const [safetyConfirmedAt, setSafetyConfirmedAt] = useState<string | null>(null)
  const [duringFeeling, setDuringFeeling] = useState<number | null>(null)
  const [duringComment, setDuringComment] = useState('')
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false)
  const [trackingStatus, setTrackingStatus] = useState('Waiting for camera')
  const [error, setError] = useState('')
  const [status, setStatus] = useState<SessionStatus>('ready')
  const [repetitions, setRepetitions] = useState(0)
  const [setNumber, setSetNumber] = useState(1)
  const [liveAngle, setLiveAngle] = useState<number | null>(null)
  const [movementMessage, setMovementMessage] = useState('Face the camera with your shoulders visible.')
  const [restRemaining, setRestRemaining] = useState(restSeconds())
  const [setReports, setSetReports] = useState<NeckSetReport[]>([])
  const [restDuration] = useState(restSeconds)
  const [restPhase, setRestPhase] = useState<'set' | 'exercise'>('set')

  function updateStatus(next: SessionStatus) {
    statusRef.current = next
    setStatus(next)
  }

  async function startCamera() {
    setError('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      })
      streamRef.current = stream
      setCameraOn(true)
    } catch {
      setTrackingStatus('Camera unavailable')
      setError('Camera access unavailable. Allow camera permission and try again.')
    }
  }

  useEffect(() => {
    if (cameraOn && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => setError('Unable to start camera preview.'))
    }
  }, [cameraOn])

  useEffect(() => {
    if (!cameraOn) return
    let cancelled = false
    let animationFrame = 0
    let landmarker: PoseLandmarker | null = null

    async function initialize() {
      try {
        setTrackingStatus('Loading pose detection')
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
        )
        landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        })
        if (cancelled) { landmarker.close(); return }
        landmarkerRef.current = landmarker
        const video = videoRef.current
        const canvas = canvasRef.current
        if (!video || !canvas) throw new Error('Camera preview not found.')

        function detect() {
          if (cancelled || !video || !canvas || !landmarker || video.readyState < 2) {
            if (!cancelled) animationFrame = requestAnimationFrame(detect)
            return
          }
          const width = video.videoWidth
          const height = video.videoHeight
          if (!width || !height) { animationFrame = requestAnimationFrame(detect); return }
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
          }
          const context = canvas.getContext('2d')
          if (!context) return
          context.clearRect(0, 0, width, height)
          try {
            const result = landmarker.detectForVideo(video, performance.now())
            if (result.landmarks.length) {
              const points = result.landmarks[0] as PosePoint[]
              context.strokeStyle = '#D8C4A8'
              context.lineWidth = Math.max(3, width / 250)
              CONNECTIONS.forEach(([a, b]) => {
                if (confidence(points[a]) < 0.3 || confidence(points[b]) < 0.3) return
                context.beginPath()
                context.moveTo(points[a].x * width, points[a].y * height)
                context.lineTo(points[b].x * width, points[b].y * height)
                context.stroke()
              })
              // Draw visible landmark markers on the head and shoulder joints.
              ;[0, 7, 8, 11, 12].forEach((index) => {
                const point = points[index]
                if (confidence(point) < 0.3) return
                context.beginPath()
                context.fillStyle = '#B89B78'
                context.arc(point.x * width, point.y * height, Math.max(5, width / 180), 0, Math.PI * 2)
                context.fill()
                context.lineWidth = Math.max(2, width / 500)
                context.strokeStyle = '#F7F2E9'
                context.stroke()
              })
              const required = [7, 8, 11, 12]
              const visible = required.every((index) => confidence(points[index]) >= MIN_VISIBILITY)
              if (visible) {
                setTrackingStatus('Head and shoulders detected')
                const raw = signedHeadTilt(points)
                if (raw !== null && Number.isFinite(raw)) {
                  historyRef.current = [...historyRef.current.slice(-4), raw]
                  const angle = median(historyRef.current)
                  setLiveAngle(angle)
                  if (statusRef.current === 'exercising') {
                    if (neutralRef.current === null) {
                      neutralRef.current = angle
                      setMovementMessage('Neutral position calibrated. Begin with a gentle left tilt.')
                    } else {
                      const delta = angle - neutralRef.current
                      // Side bends are measured as deviation from the user's calibrated neutral.
                      const leftMagnitude = Math.max(0, -delta)
                      const rightMagnitude = Math.max(0, delta)
                      const now = performance.now()
                      if (phaseRef.current === 'left') {
                        if (leftMagnitude >= 8) frameCountRef.current++
                        else frameCountRef.current = 0
                        if (frameCountRef.current >= REQUIRED_FRAMES) {
                          leftPeakRef.current = leftMagnitude
                          phaseRef.current = 'center-after-left'
                          frameCountRef.current = 0
                          setMovementMessage('Left tilt detected. Return to neutral.')
                        }
                      } else if (phaseRef.current === 'center-after-left') {
                        leftPeakRef.current = Math.max(leftPeakRef.current, leftMagnitude)
                        if (Math.abs(delta) <= 3) frameCountRef.current++
                        else frameCountRef.current = 0
                        if (frameCountRef.current >= REQUIRED_FRAMES) {
                          phaseRef.current = 'right'
                          frameCountRef.current = 0
                          setMovementMessage('Neutral detected. Gently tilt to the right.')
                        }
                      } else if (phaseRef.current === 'right') {
                        if (rightMagnitude >= 8) frameCountRef.current++
                        else frameCountRef.current = 0
                        if (frameCountRef.current >= REQUIRED_FRAMES) {
                          rightPeakRef.current = rightMagnitude
                          phaseRef.current = 'center-after-right'
                          frameCountRef.current = 0
                          setMovementMessage('Right tilt detected. Return to neutral to complete the repetition.')
                        }
                      } else {
                        rightPeakRef.current = Math.max(rightPeakRef.current, rightMagnitude)
                        if (Math.abs(delta) <= 3) frameCountRef.current++
                        else frameCountRef.current = 0
                        if (frameCountRef.current >= REQUIRED_FRAMES && now - lastRepTimeRef.current > MIN_REP_INTERVAL_MS) {
                          const record = { left: Math.round(leftPeakRef.current * 10) / 10, right: Math.round(rightPeakRef.current * 10) / 10 }
                          repDataRef.current = [...repDataRef.current, record]
                          const next = repDataRef.current.length
                          setRepetitions(next)
                          lastRepTimeRef.current = now
                          phaseRef.current = 'left'
                          leftPeakRef.current = 0
                          rightPeakRef.current = 0
                          frameCountRef.current = 0
                          setMovementMessage(`Repetition ${next} recorded. Begin the next gentle left tilt.`)
                          if (next >= TARGET_REPS) finishSet()
                        }
                      }
                    }
                  }
                }
              } else {
                setTrackingStatus('Move head and both shoulders into view')
                setLiveAngle(null)
                frameCountRef.current = 0
              }
            } else {
              setTrackingStatus('No body detected')
              setLiveAngle(null)
            }
          } catch {
            setTrackingStatus('Tracking paused')
          }
          animationFrame = requestAnimationFrame(detect)
        }
        detect()
      } catch (err) {
        console.error('Neck side-bend tracking error:', err)
        if (!cancelled) {
          setTrackingStatus('Tracking unavailable')
          setError('Unable to load pose detection. Check your connection and try again.')
        }
      }
    }
    initialize()
    return () => {
      cancelled = true
      cancelAnimationFrame(animationFrame)
      landmarker?.close()
      landmarkerRef.current = null
    }
  }, [cameraOn])

  function finishSet() {
    const values = repDataRef.current
    const angles = values.map((item) => (item.left + item.right) / 2)
    const current = {
      setNumber,
      repetitions: values.length,
      angles,
      bestAngle: angles.length ? Math.max(...angles) : null,
      averageAngle: angles.length ? Math.round(angles.reduce((a, b) => a + b, 0) / angles.length) : null,
      targetRepetitions: TARGET_REPS,
    }
    setSetReports((previous) => [...previous.filter((item) => item.setNumber !== setNumber), current])
    setRestPhase(setNumber < TARGET_SETS ? 'set' : 'exercise')
    updateStatus('resting')
    setRestRemaining(restDuration)
    setMovementMessage('Set complete. Rest period started.')
    speak('Set complete. Time to rest.')
  }

  function saveReport(reportStatus: 'completed' | 'incomplete' = 'completed') {
    if (completionSentRef.current) return
    completionSentRef.current = true
    const records = repDataRef.current
    const angles = records.map((item) => (item.left + item.right) / 2)
    const sets = [...setReports]
    const report: NeckSessionReport = {
      id: `neck-side-bends-${Date.now()}`,
      patientName: 'Neck Baby',
      exercise: 'Neck side bends',
      completedAt: new Date().toISOString(),
      status: reportStatus,
      targetRepetitionsPerSet: TARGET_REPS,
      targetSets: TARGET_SETS,
      restSeconds: restDuration,
      totalRepetitions: records.length,
      sets,
      repAngles: angles,
      movementMetrics: {
        leftTiltDegrees: records.map((item) => item.left),
        rightTiltDegrees: records.map((item) => item.right),
      },
      dataQualityNote: '2D webcam pose estimates are experimental and are not clinically validated. Camera angle, head rotation, landmark visibility, and posture can affect readings.',
      safetyConfirmation: {
        spaceClear: safetyChecks[0],
        supportStable: safetyChecks[1],
        cameraReady: safetyChecks[2],
        confirmedAt: safetyConfirmedAt || new Date().toISOString(),
      },
      patientFeedback: {
        before: { rating: beforeFeeling, label: beforeFeeling === null ? 'Not provided' : painLabel(beforeFeeling), comment: beforeComment },
        during: { rating: null, label: 'Not provided', comment: '' },
        postExercise: { rating: duringFeeling, label: duringFeeling === null ? 'Not provided' : painLabel(duringFeeling), comment: duringComment },
      },
      aiAnalysisInput: {
        purpose: 'Provide an OT-facing descriptive summary of observed neck side-bend movement, not a diagnosis or treatment recommendation.',
        safetyConfirmation: {
          spaceClear: safetyChecks[0],
          supportStable: safetyChecks[1],
          cameraReady: safetyChecks[2],
          confirmedAt: safetyConfirmedAt || new Date().toISOString(),
        },
        priorityPatientFeedback: {
          beforeExercise: { rating: beforeFeeling, label: beforeFeeling === null ? 'Not provided' : painLabel(beforeFeeling), comment: beforeComment },
          duringExercise: { rating: null, label: 'Not provided', comment: '' },
          postExercise: { rating: duringFeeling, label: duringFeeling === null ? 'Not provided' : painLabel(duringFeeling), comment: duringComment },
          interpretation: "Treat patient-reported feelings and comments as high-priority context for OT review. Report them clearly, compare pre-exercise and post-exercise ratings, and do not infer a diagnosis from the patient's self-reported pain or discomfort rating.",
        },
        metrics: ['completed repetitions', 'left tilt movement proxy per rep', 'right tilt movement proxy per rep', 'left/right consistency', 'set-by-set performance', 'data quality limitations'],
        instruction: 'Lead the summary with patient-reported before- and after-exercise feedback. Then describe observed movement trends and measurement limitations. Do not infer pain, strength, diagnosis, or clinical range of motion.',
      },
    }
    try {
      const previous = JSON.parse(localStorage.getItem(REPORTS_KEY) || '[]')
      localStorage.setItem(REPORTS_KEY, JSON.stringify([...previous, report]))
    } catch (err) {
      console.error('Unable to save neck side-bend report:', err)
    }
    onComplete(report)
  }

  useEffect(() => {
    if (status !== 'resting') return
    const endTime = Date.now() + restDuration * 1000
    const interval = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((endTime - Date.now()) / 1000))
      setRestRemaining(remaining)
      if (remaining <= 0) {
        window.clearInterval(interval)
        if (restPhase === 'set' && setNumber < TARGET_SETS) {
          setSetNumber((value) => value + 1)
          setRepetitions(0)
          repDataRef.current = []
          neutralRef.current = null
          phaseRef.current = 'left'
          frameCountRef.current = 0
          historyRef.current = []
          updateStatus('exercising')
          setMovementMessage('Rest complete. Recalibrate neutral, then begin the next set.')
          speak('Rest complete. Begin your next set when ready.')
        } else {
          updateStatus('completed')
          setMovementMessage('Session complete. Please share how you felt during the exercise.')
        }
      }
    }, 250)
    return () => window.clearInterval(interval)
  }, [status, restDuration, restPhase, setNumber])

  function startSession() {
    if (!cameraOn) return
    completionSentRef.current = false
    setDuringFeeling(null)
    setDuringComment('')
    setFeedbackSubmitted(false)
    repDataRef.current = []
    setSetReports([])
    setRepetitions(0)
    setSetNumber(1)
    neutralRef.current = null
    phaseRef.current = 'left'
    frameCountRef.current = 0
    historyRef.current = []
    lastRepTimeRef.current = 0
    updateStatus('exercising')
    setMovementMessage('Sit facing the camera. Hold a comfortable neutral head position for calibration.')
    speak('Your neck side-bend session is starting.')
  }

  function pauseSession() {
    updateStatus('paused')
    frameCountRef.current = 0
    setMovementMessage('Session paused.')
  }

  function resumeSession() {
    phaseRef.current = 'left'
    neutralRef.current = null
    frameCountRef.current = 0
    updateStatus('exercising')
    setMovementMessage('Return to a comfortable neutral position for recalibration.')
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    setCameraOn(false)
    if (statusRef.current !== 'completed') updateStatus('ready')
    setTrackingStatus('Camera off')
    setLiveAngle(null)
  }

  useEffect(() => () => streamRef.current?.getTracks().forEach((track) => track.stop()), [])


  useEffect(() => {
    if (status === 'completed' && workflowStage === 'exercise') setWorkflowStage('post')
  }, [status, workflowStage])

  const progress = (repetitions / TARGET_REPS) * 100
  const latestRecord = repDataRef.current[repDataRef.current.length - 1]

  const updateSafetyCheck = (index: number, checked: boolean) => {
    setSafetyChecks((previous) => previous.map((value, item) => item === index ? checked : value))
  }

  if (workflowStage === 'pre' || workflowStage === 'safety' || workflowStage === 'post') {
    const isPre = workflowStage === 'pre'
    const isSafety = workflowStage === 'safety'
    const isPost = workflowStage === 'post'
    const selectedPain = isPost ? duringFeeling : beforeFeeling
    const setSelectedPain = isPost ? setDuringFeeling : setBeforeFeeling
    const selectedComment = isPost ? duringComment : beforeComment
    const setSelectedComment = isPost ? setDuringComment : setBeforeComment
    const feedbackId = isPost ? 'post-exercise-feedback-comment' : 'pre-exercise-feedback-comment'
    return (
      <div className="dashboard">
        <header className="app-header">
          <BrandLogo onClick={onBack} />
        </header>
        <main className="session-content workflow-gate">
          <span className="eyebrow">PATIENT EXERCISE WORKFLOW</span>
          <p className="workflow-step">{isPre ? 'STEP 1 OF 4' : isSafety ? 'STEP 2 OF 4' : 'STEP 4 OF 4'}</p>
          <h1>{isPre ? 'How are you feeling?' : isSafety ? 'Check your space' : 'How are you feeling now?'}</h1>
          {!isPre && <p className="session-subtitle">{isSafety ? 'Make sure you are safe and ready before you start.' : 'Please share how you feel after the exercise.'}</p>}
          {(isPre || isPost) && <section className="patient-feedback-card workflow-feedback-card">
            <h2>{isPre ? 'Pain or discomfort before exercise' : 'Pain or discomfort after exercise'}</h2>
            <p>Choose a number from 0 to 10.</p>
            <div className="pain-scale" role="group" aria-label={isPre ? 'Pain before exercise, from zero to ten' : 'Pain after exercise, from zero to ten'}>
              {Array.from({ length: 11 }, (_, value) => (
                <button key={value} type="button" className={`pain-scale-button pain-level-${value}${selectedPain === value ? ' selected' : ''}`} aria-label={`${value} out of 10`} aria-pressed={selectedPain === value} onClick={() => setSelectedPain(value)}>{value}</button>
              ))}
            </div>
            <div className="pain-scale-anchors" aria-hidden="true"><span><strong>0</strong>No pain</span><span><strong>5</strong>Moderate</span><span><strong>10</strong>Worst pain</span></div>
            <>
              <textarea id={feedbackId} className="feedback-comment-input" value={selectedComment} onChange={(event) => setSelectedComment(event.target.value)} rows={3} placeholder="Add an optional comment." />
            </>
          </section>}
          {isSafety && <section className="workflow-safety-card">
            <div className="workflow-video-placeholder" aria-label="Instructional video placeholder"></div>
            <h2>Before you begin</h2>
            <p>Check each item. You can continue when all three are checked.</p>
            <label><input type="checkbox" checked={safetyChecks[0]} onChange={(event) => updateSafetyCheck(0, event.target.checked)} /> My exercise space is clear.</label>
            <label><input type="checkbox" checked={safetyChecks[1]} onChange={(event) => updateSafetyCheck(1, event.target.checked)} /> My chair or support is stable.</label>
            <label><input type="checkbox" checked={safetyChecks[2]} onChange={(event) => updateSafetyCheck(2, event.target.checked)} /> My camera is ready.</label>
          </section>}
          <div className="workflow-actions">
            {isPre && <button className="primary-action" disabled={beforeFeeling === null} onClick={() => setWorkflowStage('safety')}>Continue</button>}
            {isSafety && <button className="primary-action" disabled={!safetyChecks.every(Boolean)} onClick={() => { setSafetyConfirmedAt(new Date().toISOString()); setWorkflowStage('exercise') }}>I'm ready</button>}
            {isPost && <button className="primary-action" disabled={duringFeeling === null} onClick={() => { setFeedbackSubmitted(true); saveReport('completed') }}>Submit and finish</button>}
          </div>
        </main>
      </div>
    )
  }

  const guidance = (() => {
    if (error) return { tone: 'stop', message: 'Stop and check your position' }
    if (!cameraOn || /move head|no body|waiting for|looking for|unavailable/i.test(trackingStatus)) {
      return { tone: 'adjust', message: cameraOn ? 'Keep your head and shoulders in view' : 'Enable camera to begin' }
    }
    if (status === 'resting') return { tone: 'continue', message: 'Rest and recover' }
    if (status === 'paused') return { tone: 'continue', message: 'Session paused' }
    if (status === 'completed') return { tone: 'good', message: 'Session complete!' }
    if (status === 'exercising' && liveAngle !== null) return { tone: 'good', message: 'Keep going!' }
    return { tone: 'continue', message: 'Ready when you are' }
  })()

  return (
    <div className="dashboard knee-session-dashboard">
      <header className="app-header knee-session-header">
        <button
          type="button"
          className="knee-session-wordmark header-brand-button"
          onClick={onBack}
          aria-label="Return to patient home"
          title="Return to patient home"
        >
          <span className="knee-session-brand-mark" aria-hidden="true">
            <svg viewBox="0 0 100 100" fill="none">
              <path d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
              <path d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
            </svg>
          </span>
          <span>kinetiQ</span>
        </button>
        <span className="knee-header-spacer" aria-hidden="true" />
      </header>

      <main className="session-content knee-session-content">
        <span className="eyebrow">NECK REHABILITATION</span>
        <h1>Exercise Session</h1>

        <div className={`live-guidance-banner guidance-${guidance.tone}`} role="status" aria-live="polite">
          <span className="guidance-symbol" aria-hidden="true">
            {guidance.tone === 'good' ? '✓' : guidance.tone === 'stop' ? '!' : guidance.tone === 'adjust' ? '↗' : '●'}
          </span>
          <span>{guidance.message}</span>
        </div>

        <div className="knee-session-layout">
          <section className="camera-card knee-camera-card">
            <div className="camera-heading">
              <div>
                <strong>LIVE CAMERA</strong>
                <p>Keep your head and both shoulders visible.</p>
              </div>
              <span className={`camera-status ${cameraOn ? 'active' : ''}`}>
                <span className="status-dot" /> {cameraOn ? 'Tracking' : 'Camera off'}
              </span>
            </div>

            <div className="camera-preview knee-camera-preview">
              {cameraOn ? (
                <div className="pose-stage">
                  <video ref={videoRef} autoPlay playsInline muted className="camera-video" />
                  <canvas ref={canvasRef} className="pose-canvas" />
                </div>
              ) : (
                <div className="camera-placeholder">
                  <div className="camera-symbol">▣</div>
                  <button type="button" className="preview-enable-button" onClick={startCamera}>Enable camera</button>
                </div>
              )}
            </div>

            <div className="tracking-indicator">
              <span className="tracking-dot" />
              <span>{trackingStatus}</span>
            </div>
            {error && <p className="camera-error">{error}</p>}
            {cameraOn && <button className="secondary-action" onClick={stopCamera}>Turn camera off</button>}
          </section>

          <div className="knee-session-side-column">
            <section className="exercise-demo-card">
              <div className="knee-card-heading">
                <span className="demo-play-icon" aria-hidden="true">▶</span>
                <strong>EXERCISE DEMONSTRATION</strong>
              </div>
              <div className="knee-demo-animation neck-demo-animation" role="img" aria-label="Neck side bends: gently tilt your head toward one shoulder, return to center, then tilt toward the other shoulder">
                <svg viewBox="0 0 620 220" aria-hidden="true">
                  <g className="demo-person demo-person-static" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="112" cy="48" r="22" />
                    <path d="M112 70 L112 154 M112 95 L75 125 M112 95 L149 125 M75 125 L75 174 L149 174 L149 125" />
                    <path d="M112 48 L96 60" />
                  </g>
                  <path d="M260 108 H335 M315 88 L337 108 L315 128" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
                  <g className="demo-person demo-person-moving" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="438" cy="48" r="22" />
                    <path d="M438 70 L438 154 M438 95 L401 125 M438 95 L475 125 M401 125 L401 174 L475 174 L475 125" />
                    <path d="M438 48 L454 60" />
                  </g>
                  <path d="M548 85 L558 67 M572 91 L590 81" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
                </svg>
                <div className="demo-caption">Left tilt <span>→</span> Right tilt</div>
              </div>
            </section>

            <div className="knee-session-metrics">
              <div className="knee-metric-tile">
                <span>REPS</span>
                <strong>{repetitions}/{TARGET_REPS}</strong>
              </div>
              <div className="knee-metric-tile">
                <span>SETS</span>
                <strong>{setNumber}/{TARGET_SETS}</strong>
              </div>
              <div className={`knee-metric-tile ${status === 'resting' ? 'resting' : ''}`}>
                <span>REST</span>
                <strong>{status === 'resting' ? `${restRemaining}s` : `${restDuration}s`}</strong>
              </div>
            </div>

            <div className="knee-session-controls">
              {status === 'ready' && <button className="primary-action" disabled={!cameraOn} onClick={startSession}>Start exercise</button>}
              {status === 'exercising' && <button className="primary-action" onClick={pauseSession}>Pause session</button>}
              {status === 'paused' && <button className="primary-action" onClick={resumeSession}>Resume session</button>}
              {status === 'resting' && <p className="analysis-feedback">Your recovery timer is running automatically.</p>}
            </div>
            {status === 'completed' && feedbackSubmitted && (
              <p className="analysis-feedback" role="status">Your feedback has been saved for your therapist.</p>
            )}
          </div>
        </div>


        <p className="demo-note knee-demo-note">
          Experimental movement tracking. Neck side-bend values are estimated from a 2D webcam view and are not clinically validated cervical angles. Stop if you experience pain and follow your therapist's instructions.
        </p>
      </main>
    </div>
  )
}

export default NeckSideBends
