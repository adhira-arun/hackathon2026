import { useEffect, useRef, useState } from 'react'
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'
import type { KneeSessionReport } from './KneeSession'
import './App.css'

type Props = {
  onBack: () => void
  onComplete: (report: KneeSessionReport) => void
}

type Point = { x: number; y: number; visibility?: number; presence?: number }
type Status = 'ready' | 'exercising' | 'resting' | 'paused' | 'completed'

const TARGET_REPS = 5
const TARGET_SETS = 1
const MIN_CONFIDENCE = 0.45
const REQUIRED_FRAMES = 3
const MIN_REP_INTERVAL_MS = 900
const REST_KEY = 'kinetiQ.ot.restSeconds'
const REPORTS_KEY = 'kinetiQ.sessionReports'

// Fixed demonstration reference: a raise is detected at 170° or lower
// (10° of movement from the 180° reference), and completes on return to 175° or higher.
// These camera-estimated thresholds are not clinical targets.
const STANDING_REFERENCE_DEGREES = 180
const RAISE_MOVEMENT_DEGREES = 10
const RETURN_TOLERANCE_DEGREES = 5
const RAISE_THRESHOLD_DEGREES = STANDING_REFERENCE_DEGREES - RAISE_MOVEMENT_DEGREES // 170°
const RETURN_THRESHOLD_DEGREES = STANDING_REFERENCE_DEGREES - RETURN_TOLERANCE_DEGREES // 175°

function confidence(point?: Point) {
  if (!point) return 0
  const values = [point.visibility, point.presence].filter(
    (value): value is number => typeof value === 'number'
  )
  return values.length ? Math.max(...values) : 0
}

function angleAtJoint(a: Point, b: Point, c: Point) {
  const radians =
    Math.atan2(c.y - b.y, c.x - b.x) -
    Math.atan2(a.y - b.y, a.x - b.x)
  let degrees = Math.abs(radians * (180 / Math.PI))
  if (degrees > 180) degrees = 360 - degrees
  return Math.round(degrees)
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function restSeconds() {
  const value = Number(localStorage.getItem(REST_KEY) || 45)
  return Number.isFinite(value) ? Math.max(5, Math.min(300, value)) : 45
}

function painLabel(score: number) {
  if (score === 0) return 'No pain'
  if (score <= 2) return 'Mild'
  if (score <= 4) return 'Moderate'
  if (score <= 7) return 'Severe'
  if (score <= 9) return 'Very severe'
  return 'Worst pain'
}

export default function StandingKneeSession({ onComplete, onBack }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)
  const statusRef = useRef<Status>('ready')
  const phaseRef = useRef<'standing' | 'raised'>('standing')
  const selectedSideRef = useRef<number[] | null>(null)
  const angleHistoryRef = useRef<number[]>([])
  const raiseFramesRef = useRef(0)
  const returnFramesRef = useRef(0)
  const lastRepTimeRef = useRef(0)
  const peakRef = useRef(0)
  const repAnglesRef = useRef<number[]>([])
  const reportsRef = useRef<KneeSessionReport['sets']>([])
  const completedRef = useRef(false)
  const setRef = useRef(1)

  const [cameraOn, setCameraOn] = useState(false)
  const [status, setStatus] = useState<Status>('ready')
  const [beforeFeeling, setBeforeFeeling] = useState<number | null>(null)
  const [beforeComment, setBeforeComment] = useState('')
  const [workflowStage, setWorkflowStage] = useState<'pre' | 'safety' | 'exercise' | 'post'>('pre')
  const [safetyChecks, setSafetyChecks] = useState([false, false, false])
  const [safetyConfirmedAt, setSafetyConfirmedAt] = useState<string | null>(null)
  const [duringFeeling, setDuringFeeling] = useState<number | null>(null)
  const [duringComment, setDuringComment] = useState('')
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false)
  const [tracking, setTracking] = useState('Waiting for camera')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('Stand sideways to the camera with your full upper body and legs visible.')
  const [hipAngle, setHipAngle] = useState<number | null>(null)
  const [sideLabel, setSideLabel] = useState('Not selected')
  const [reps, setReps] = useState(0)
  const [setNumber, setSetNumber] = useState(1)
  const [repAngles, setRepAngles] = useState<number[]>([])
  const [setReports, setSetReports] = useState<KneeSessionReport['sets']>([])
  const [restPhase, setRestPhase] = useState<'set' | 'exercise'>('set')
  const restDuration = useRef(restSeconds()).current
  const [restRemaining, setRestRemaining] = useState(restDuration)

  function updateStatus(next: Status) {
    statusRef.current = next
    setStatus(next)
  }

  function resetSmoothing() {
    angleHistoryRef.current = []
    raiseFramesRef.current = 0
    returnFramesRef.current = 0
    peakRef.current = 0
  }

  async function startCamera() {
    setError('')
    setTracking('Connecting camera')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      })
      streamRef.current = stream
      setCameraOn(true)
    } catch {
      setTracking('Camera unavailable')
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
    let frame = 0
    let landmarker: PoseLandmarker | null = null

    async function initialize() {
      try {
        setTracking('Loading pose detection')
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
        )
        if (cancelled) return
        landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        })
        if (cancelled) {
          landmarker.close()
          return
        }
        landmarkerRef.current = landmarker
        const video = videoRef.current
        const canvas = canvasRef.current
        if (!video || !canvas) throw new Error('Camera preview not found.')
        await video.play()
        setTracking('Looking for your body')

        function detect() {
          if (cancelled || !video || !canvas || !landmarker || video.readyState < 2) {
            if (!cancelled) frame = requestAnimationFrame(detect)
            return
          }
          const width = video.videoWidth
          const height = video.videoHeight
          if (!width || !height) {
            frame = requestAnimationFrame(detect)
            return
          }
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
          }
          const ctx = canvas.getContext('2d')
          if (!ctx) return
          ctx.clearRect(0, 0, width, height)

          try {
            const result = landmarker.detectForVideo(video, performance.now())
            if (result.landmarks.length) {
              const points = result.landmarks[0] as Point[]
              setTracking('Body detected')

              // Draw shoulder, hip, knee and the rest of the visible pose.
              const links = [
                [11, 12], [11, 23], [12, 24], [23, 24],
                [23, 25], [25, 27], [24, 26], [26, 28],
                [11, 13], [13, 15], [12, 14], [14, 16],
              ]
              ctx.strokeStyle = '#D8C4A8'
              ctx.lineWidth = Math.max(3, width / 250)
              ctx.lineCap = 'round'
              links.forEach(([a, b]) => {
                if (confidence(points[a]) < 0.3 || confidence(points[b]) < 0.3) return
                ctx.beginPath()
                ctx.moveTo(points[a].x * width, points[a].y * height)
                ctx.lineTo(points[b].x * width, points[b].y * height)
                ctx.stroke()
              })
              points.forEach((point) => {
                if (confidence(point) < 0.3) return
                ctx.beginPath()
                ctx.arc(point.x * width, point.y * height, Math.max(4, width / 180), 0, Math.PI * 2)
                ctx.fillStyle = '#FFFFFF'
                ctx.fill()
                ctx.lineWidth = 2
                ctx.strokeStyle = '#A39788'
                ctx.stroke()
              })

              // Lock onto the more visible side once the patient starts.
              if (statusRef.current === 'exercising' && !selectedSideRef.current) {
                const left = Math.min(confidence(points[11]), confidence(points[23]), confidence(points[25]))
                const right = Math.min(confidence(points[12]), confidence(points[24]), confidence(points[26]))
                if (Math.max(left, right) >= MIN_CONFIDENCE) {
                  const isLeft = left >= right
                  selectedSideRef.current = isLeft ? [11, 23, 25] : [12, 24, 26]
                  setSideLabel(isLeft ? 'Left side' : 'Right side')
                  setTracking(`${isLeft ? 'Left' : 'Right'} side locked`)
                  setMessage('Side detected. Begin standing comfortably with your knee relaxed.')
                  resetSmoothing()
                } else {
                  setTracking('Waiting for shoulder, hip and knee')
                  setMessage('Move farther into view so your shoulder, hip and knee are visible.')
                }
              }

              if (selectedSideRef.current) {
                const [shoulderIndex, hipIndex, kneeIndex] = selectedSideRef.current
                const shoulder = points[shoulderIndex]
                const hip = points[hipIndex]
                const knee = points[kneeIndex]
                const visible = Math.min(confidence(shoulder), confidence(hip), confidence(knee))
                if (visible < MIN_CONFIDENCE) {
                  setHipAngle(null)
                  setTracking('Leg temporarily out of view')
                  if (statusRef.current === 'exercising') {
                    phaseRef.current = 'standing'
                    resetSmoothing()
                    setMessage('Tracking paused. Bring your shoulder, hip and knee back into view.')
                  }
                } else {
                  const raw = angleAtJoint(shoulder, hip, knee)
                  if (!Number.isFinite(raw) || raw < 45 || raw > 180) {
                    setHipAngle(null)
                    setTracking('Unreliable angle — reposition')
                    resetSmoothing()
                  } else {
                    angleHistoryRef.current = [...angleHistoryRef.current.slice(-4), raw]
                    const angle = median(angleHistoryRef.current)
                    setHipAngle(angle)

                    if (statusRef.current === 'exercising' && angleHistoryRef.current.length >= 3) {
                      const now = performance.now()
                      if (phaseRef.current === 'standing') {
                        raiseFramesRef.current = angle <= RAISE_THRESHOLD_DEGREES ? raiseFramesRef.current + 1 : 0
                        if (raiseFramesRef.current >= REQUIRED_FRAMES && now - lastRepTimeRef.current > MIN_REP_INTERVAL_MS) {
                          phaseRef.current = 'raised'
                          peakRef.current = angle
                          raiseFramesRef.current = 0
                          setMessage('Knee raise detected. Slowly lower your foot to standing.')
                        }
                      } else {
                        peakRef.current = Math.min(peakRef.current || angle, angle)
                        returnFramesRef.current = angle >= RETURN_THRESHOLD_DEGREES ? returnFramesRef.current + 1 : 0
                        if (returnFramesRef.current >= REQUIRED_FRAMES && repAnglesRef.current.length < TARGET_REPS) {
                          phaseRef.current = 'standing'
                          lastRepTimeRef.current = now
                          returnFramesRef.current = 0
                          const nextAngles = [...repAnglesRef.current, peakRef.current]
                          repAnglesRef.current = nextAngles
                          setRepAngles(nextAngles)
                          setReps(nextAngles.length)
                          setMessage(`Repetition ${nextAngles.length} recorded. Return to a comfortable standing position.`)

                          if (nextAngles.length >= TARGET_REPS) {
                            const currentSet = setRef.current
                            const best = Math.min(...nextAngles)
                            const average = Math.round(nextAngles.reduce((sum, value) => sum + value, 0) / nextAngles.length)
                            const setReport = {
                              setNumber: currentSet,
                              repetitions: nextAngles.length,
                              angles: nextAngles,
                              bestAngle: best,
                              averageAngle: average,
                              targetRepetitions: TARGET_REPS,
                            }
                            reportsRef.current = [...reportsRef.current.filter((item) => item.setNumber !== currentSet), setReport]
                            setSetReports(reportsRef.current)
                            const nextPhase = currentSet < TARGET_SETS ? 'set' : 'exercise'
                            setRestPhase(nextPhase)
                            updateStatus('resting')
                            setMessage(nextPhase === 'set' ? 'Set complete. Rest period started.' : 'Exercise complete. Final recovery period started.')
                          }
                          peakRef.current = 0
                        }
                      }
                    }
                  }
                }
              }
            } else {
              setTracking('No body detected')
              setHipAngle(null)
              if (statusRef.current === 'exercising') {
                phaseRef.current = 'standing'
                resetSmoothing()
                setMessage('Move into view of the camera.')
              }
            }
          } catch (err) {
            console.error('Pose detection error:', err)
            setTracking('Tracking paused')
          }
          frame = requestAnimationFrame(detect)
        }
        detect()
      } catch (err) {
        console.error('MediaPipe initialization error:', err)
        if (!cancelled) {
          setTracking('Tracking unavailable')
          setError('Unable to load pose detection. Check your internet connection and try again.')
        }
      }
    }
    initialize()
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      landmarker?.close()
      landmarkerRef.current = null
      const ctx = canvasRef.current?.getContext('2d')
      if (ctx && canvasRef.current) ctx.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height)
    }
  }, [cameraOn])

  function saveReport(reportStatus: 'completed' | 'incomplete' = 'completed') {
    if (completedRef.current) return
    completedRef.current = true
    const sets = [...reportsRef.current]
    const currentSaved = sets.some((item) => item.setNumber === setNumber)
    const angles = sets.flatMap((item) => item.angles)
    if (!currentSaved) angles.push(...repAnglesRef.current)
    const report: KneeSessionReport = {
      id: `standing-knee-${Date.now()}`,
      patientName: 'Knee Baby',
      exercise: 'Standing knee raise',
      completedAt: new Date().toISOString(),
      status: reportStatus,
      targetRepetitionsPerSet: TARGET_REPS,
      targetSets: TARGET_SETS,
      // Existing report schema names are retained for OT dashboard compatibility.
      // These values represent estimated hip angle, not knee extension.
      extensionThresholdDegrees: RAISE_THRESHOLD_DEGREES,
      returnThresholdDegrees: RETURN_THRESHOLD_DEGREES,
      restSeconds: restDuration,
      totalRepetitions: angles.length,
      bestExtensionAngle: angles.length ? Math.min(...angles) : null,
      averageExtensionAngle: angles.length
        ? Math.round(angles.reduce((sum, value) => sum + value, 0) / angles.length)
        : null,
      sets,
      repAngles: angles,
      dataQualityNote: 'Angles are 2D webcam estimates of the hip angle, not clinically validated measurements. Camera position, occlusion, body orientation and landmark quality affect readings.',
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
        purpose: 'Provide an OT-facing descriptive summary of this demonstration session, not a diagnosis or treatment recommendation.',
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
        metrics: ['completed repetitions', 'per-repetition estimated hip angle at the raised position', 'estimated movement from the 180-degree reference (180 minus the recorded raised hip angle)', 'per-set best and average estimated hip angle', 'raise detection threshold: 170 degrees or lower', 'return threshold: 175 degrees or higher', 'completed sets', 'data quality limitations'],
        instruction: 'Lead the summary with the patient-reported before- and after-exercise feedback. Highlight any lower rating or discomfort comment for OT review. Then describe observed repetition count, recorded raised hip angles, estimated movement from the 180-degree reference, and consistency across repetitions. Explain that angles are 2D webcam estimates and are not clinically validated. Do not infer pain, strength, diagnosis or clinical range of motion.',
      },
    }
    try {
      const previous = JSON.parse(localStorage.getItem(REPORTS_KEY) || '[]')
      localStorage.setItem(REPORTS_KEY, JSON.stringify([...previous, report]))
    } catch (err) {
      console.error('Unable to save standing knee report:', err)
    }
    onComplete(report)
  }

  useEffect(() => {
    if (status !== 'resting') return
    setRestRemaining(restDuration)
    const end = Date.now() + restDuration * 1000
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((end - Date.now()) / 1000))
      setRestRemaining(remaining)
      if (remaining <= 0) {
        window.clearInterval(timer)
        if (restPhase === 'set' && setNumber < TARGET_SETS) {
          const nextSet = setNumber + 1
          setSetNumber(nextSet)
          setRef.current = nextSet
          setReps(0)
          repAnglesRef.current = []
          setRepAngles([])
          phaseRef.current = 'standing'
          lastRepTimeRef.current = 0
          resetSmoothing()
          updateStatus('exercising')
          setMessage('Rest complete. Begin the next set when ready.')
        } else {
          updateStatus('completed')
          setMessage('Exercise complete. Please share how you felt during the exercise.')
        }
      }
    }, 250)
    return () => window.clearInterval(timer)
  }, [status, restDuration, restPhase, setNumber])

  function startSession() {
    if (!cameraOn) return
    completedRef.current = false
    setDuringFeeling(null)
    setDuringComment('')
    setFeedbackSubmitted(false)
    repAnglesRef.current = []
    reportsRef.current = []
    setSetReports([])
    setRepAngles([])
    setReps(0)
    setSetNumber(1)
    setRef.current = 1
    selectedSideRef.current = null
    setSideLabel('Waiting for side')
    phaseRef.current = 'standing'
    lastRepTimeRef.current = 0
    resetSmoothing()
    updateStatus('exercising')
    setTracking('Waiting for shoulder, hip and knee')
    setMessage('Session started. Stand sideways to the camera with your full body visible.')
  }

  function pauseSession() {
    updateStatus('paused')
    resetSmoothing()
    setMessage('Session paused.')
  }

  function resumeSession() {
    phaseRef.current = 'standing'
    resetSmoothing()
    updateStatus('exercising')
    setMessage('Ready to continue. Start from a comfortable standing position.')
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    setCameraOn(false)
    selectedSideRef.current = null
    setSideLabel('Not selected')
    setHipAngle(null)
    setTracking('Camera off')
    resetSmoothing()
    if (statusRef.current !== 'completed') updateStatus('ready')
  }

  useEffect(() => () => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    landmarkerRef.current?.close()
  }, [])

  useEffect(() => {
    if (status === 'completed' && workflowStage === 'exercise') setWorkflowStage('post')
  }, [status, workflowStage])

  const progress = (reps / TARGET_REPS) * 100
  const allAngles = [...setReports.flatMap((item) => item.angles), ...repAngles]

  // Match the seated knee session's simple, single-message live guidance.
  const guidance = (() => {
    if (error) return { tone: 'stop', message: 'Stop and check your position' }
    if (!cameraOn || /out of view|no body|waiting for|looking for|unreliable|reposition|tracking unavailable/i.test(tracking)) {
      return { tone: 'adjust', message: cameraOn ? 'Keep your leg in view' : 'Enable camera to begin' }
    }
    if (status === 'resting') return { tone: 'continue', message: 'Rest and recover' }
    if (status === 'paused') return { tone: 'continue', message: 'Session paused' }
    if (status === 'completed') return { tone: 'good', message: 'Session complete!' }
    if (status === 'exercising' && hipAngle !== null) return { tone: 'good', message: 'Keep going!' }
    return { tone: 'continue', message: 'Ready when you are' }
  })()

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
          <button
            type="button"
            className="header-brand header-brand-button"
            onClick={onBack}
            aria-label="Return to patient home"
            title="Return to patient home"
          >
            <span className="mini-mark" aria-hidden="true">
              <svg viewBox="0 0 100 100" fill="none">
                <path d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
                <path d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
              </svg>
            </span>
            <span>kinetiQ</span>
          </button>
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
              <path
                d="M50 10 C72 25 80 40 50 50 C20 60 28 75 50 90"
                stroke="currentColor"
                strokeWidth="5"
                strokeLinecap="round"
              />
              <path
                d="M20 35 C35 15 65 15 80 35 C95 55 65 85 35 65"
                stroke="currentColor"
                strokeWidth="5"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span>kinetiQ</span>
        </button>
        <span className="knee-header-spacer" aria-hidden="true" />
      </header>

      <main className="session-content knee-session-content">
        <span className="eyebrow">KNEE REHABILITATION</span>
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
                <p>Keep your shoulder, hip and knee visible.</p>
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
              <span>{tracking}</span>
              {status === 'exercising' && <span> · {sideLabel}</span>}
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
              <div className="knee-demo-animation" role="img" aria-label="Standing knee raise: stand upright, lift one leg forward, then lower it with control">
                <svg viewBox="0 0 620 220" aria-hidden="true">
                  <g className="demo-person demo-person-static" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="112" cy="34" r="18" />
                    <path d="M112 54 L112 126 M112 76 L78 105 M112 76 L146 105" />
                    <path d="M112 126 L91 190 M112 126 L134 190" />
                    <path d="M74 190 H150" />
                  </g>
                  <path d="M260 108 H335 M315 88 L337 108 L315 128" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
                  <g className="demo-person demo-person-moving" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="438" cy="34" r="18" />
                    <path d="M438 54 L438 126 M438 76 L404 105 M438 76 L472 105" />
                    <path d="M438 126 L417 190 M438 126 L488 145 L528 145" />
                    <path d="M400 190 H476" />
                  </g>
                  <path d="M540 119 L554 101 M558 126 L578 116" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
                </svg>
                <div className="demo-caption">Stand tall <span>→</span> Lift knee forward</div>
              </div>
            </section>

            <div className="knee-session-metrics">
              <div className="knee-metric-tile">
                <span>REPS</span>
                <strong>{reps}/{TARGET_REPS}</strong>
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
              {status === 'ready' && <button className="primary-action" disabled={!cameraOn} onClick={startSession}>Start</button>}
              {status === 'exercising' && <button className="primary-action" onClick={pauseSession}>Pause session</button>}
              {status === 'paused' && <button className="primary-action" onClick={resumeSession}>Resume session</button>}
              {status === 'resting' && <button className="primary-action" onClick={pauseSession}>Pause session</button>}
            </div>
            {status === 'completed' && feedbackSubmitted && (
              <p className="analysis-feedback" role="status">Your feedback has been saved for your therapist.</p>
            )}
          </div>
        </div>

        <p className="demo-note knee-demo-note">
          Experimental movement tracking. Hip angles are estimated from a 2D webcam view and are not clinically validated. Camera position and landmark quality affect measurements. Follow your therapist's instructions.
        </p>
      </main>
    </div>
  )
}
