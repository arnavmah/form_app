/**
 * Form Renderer Component
 * 
 * Main component for rendering the complete assessment form.
 * Section-based pagination: one page per section, final page is submit confirmation.
 */

'use client';

import React, { useState, useCallback, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { QuestionInput, type AnswerValue } from './QuestionInput';
import { StudentDetailsForm, type StudentDetails, isDropoutOrAlumni } from './StudentDetailsForm';
import { deviceType, osName, osVersion, browserName, browserVersion, mobileVendor, mobileModel, engineName, getUA } from "react-device-detect";
import {
    type FormData,
    type FormSection,
    cacheForm,
    getCachedForm,
    createOfflineSubmission,
    queueImageForUpload
} from '@/lib/db';
import { isOnline, checkActualConnectivity } from '@/lib/sync';
import { detectScriptDirection } from '@/lib/scriptUtils';

interface FormRendererProps {
    formData: FormData;
    rawFormData: FormData;
    selectedLanguage: string;
    availableLanguages?: string[];
    onLanguageChange?: (language: string) => void;
    onComplete: (submissionId: number | string) => void;
}

type Step = 'student-details' | 'sections' | 'confirm' | 'complete';

export function FormRenderer({ formData, rawFormData, selectedLanguage, availableLanguages: availableLanguagesProp, onLanguageChange, onComplete }: FormRendererProps) {
    const router = useRouter();
    const [step, setStep] = useState<Step>('student-details');
    const [studentDetails, setStudentDetails] = useState<StudentDetails | null>(null);
    const [answers, setAnswers] = useState<Record<number, AnswerValue>>({});
    const [currentSectionIndex, setCurrentSectionIndex] = useState(0);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isCached, setIsCached] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Check if form is already cached on mount
    useEffect(() => {
        getCachedForm(formData.assessment_id).then(cached => {
            setIsCached(!!cached);
        });
    }, [formData.assessment_id]);

    // Warn before refresh / reload
    useEffect(() => {
        const handleBeforeUnload = (e: BeforeUnloadEvent) => {
            e.preventDefault();
            e.returnValue = "";
        };

        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => window.removeEventListener("beforeunload", handleBeforeUnload);
    }, []);

    const totalSections = formData.sections.length;
    const currentSection = formData.sections[currentSectionIndex];

    // Collect all available languages for this assessment (prefer parent-provided list)
    const availableLanguages = React.useMemo(() => {
        if (availableLanguagesProp && availableLanguagesProp.length > 0) {
            return availableLanguagesProp;
        }
        const langs = new Set<string>();
        langs.add(rawFormData?.language || 'English');
        if (rawFormData?.languages) {
            rawFormData.languages.forEach((l) => {
                if (l) langs.add(l);
            });
        }
        rawFormData?.sections.forEach((s) => {
            if (s.translations) Object.keys(s.translations).forEach((l) => langs.add(l));
            s.questions.forEach((q) => {
                if (q.translations) Object.keys(q.translations).forEach((l) => langs.add(l));
                q.options.forEach((o) => {
                    if (o.translations) Object.keys(o.translations).forEach((l) => langs.add(l));
                });
            });
        });
        if (selectedLanguage) langs.add(selectedLanguage);
        return Array.from(langs);
    }, [availableLanguagesProp, rawFormData, selectedLanguage]);

    // Handle student details submission
    const handleStudentDetailsSubmit = (details: StudentDetails) => {
        setStudentDetails(details);
        setStep('sections');
        setCurrentSectionIndex(0);
    };

    // Handle answer change
    const handleAnswerChange = useCallback((questionId: number, value: AnswerValue) => {
        setAnswers(prev => ({
            ...prev,
            [questionId]: value
        }));
    }, []);

    // Save form for offline use
    const handleSaveForOffline = async () => {
        await cacheForm(rawFormData);
        setIsCached(true);

        // Prefetch router caches for all language variants
        if (rawFormData.languages && rawFormData.languages.length > 0) {
            for (const lang of rawFormData.languages) {
                router.prefetch(`/forms/${rawFormData.assessment_id}?lang=${lang}`);
            }
        }
    };

    // Navigate sections
    const handleNextSection = () => {
        // Validate required questions
        const missingRequired = currentSection.questions.filter(q => {
            if (!q.is_required) return false;

            const ans = answers[q.question_id];
            const type = q.question_type;

            // Range questions always have a default value (even if not explicitly touched yet)
            if (type === 'range') return false;

            if (!ans) return true;

            if (type === 'mcq' || type === 'true_false' || type === 'multiple_select') {
                if (type === 'true_false') {
                    return (!ans.selectedOptions || ans.selectedOptions.length === 0) && (!ans.text || ans.text.trim() === '');
                }
                return !ans.selectedOptions || ans.selectedOptions.length === 0;
            } else if (type === 'ranking') {
                return !ans.rankingOrder || ans.rankingOrder.length === 0;
            } else if (type === 'image_upload') {
                return !ans.file && !ans.imageUrl;
            } else {
                return !ans.text || ans.text.trim() === '';
            }
        });

        if (missingRequired.length > 0) {
            setError('Please answer all required questions before proceeding.');
            window.scrollTo({ top: 0, behavior: 'smooth' });
            return;
        }

        setError(null);

        if (currentSectionIndex < totalSections - 1) {
            setCurrentSectionIndex(prev => prev + 1);
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
            setStep('confirm');
        }
    };

    const handlePrevSection = () => {
        if (currentSectionIndex > 0) {
            setCurrentSectionIndex(prev => prev - 1);
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
            setStep('student-details');
        }
    };

    const handleBackFromConfirm = () => {
        setStep('sections');
        setCurrentSectionIndex(totalSections - 1);
    };

    // Submit assessment
    const handleSubmit = async () => {
        if (!studentDetails) return;

        setIsSubmitting(true);
        setError(null);

        try {
            // Use robust connectivity check instead of navigator.onLine
            const online = await checkActualConnectivity();

            // Prepare answer data
            const processedAnswers: Record<number, {
                text?: string;
                selectedOptions?: number[];
                rankingOrder?: number[];
                imageUrl?: string;
                localImageId?: number;
            }> = {};

            for (const [questionIdStr, answer] of Object.entries(answers)) {
                const questionId = parseInt(questionIdStr, 10);
                const processed: typeof processedAnswers[number] = {};

                if (answer.text !== undefined) {
                    processed.text = answer.text;
                }
                if (answer.selectedOptions?.length) {
                    processed.selectedOptions = answer.selectedOptions;
                }
                if (answer.rankingOrder?.length) {
                    processed.rankingOrder = answer.rankingOrder;
                }
                // CRITICAL FIX: Ensure questions with files are included in processedAnswers
                // Synchronization logic depends on the key existing in the submission record
                if (answer.file) {
                    // We don't store the file blob here (it goes to pendingImages), 
                    // but we MUST have the key in the object so sync knows this question was answered.
                    // We can add a temporary marker or just ensure the object exists.
                    processed.localImageId = -1; // Marker to indicate pending image
                }

                processedAnswers[questionId] = processed;
            }

            if (online) {
                // ONLINE: Submit directly to server
                for (const [questionIdStr, answer] of Object.entries(answers)) {
                    if (answer.file) {
                        const questionId = parseInt(questionIdStr, 10);
                        const formDataUpload = new FormData();
                        formDataUpload.append('file', answer.file);

                        const uploadResponse = await fetch('/api/upload', {
                            method: 'POST',
                            body: formDataUpload
                        });

                        if (uploadResponse.ok) {
                            const result = await uploadResponse.json();
                            processedAnswers[questionId] = {
                                ...processedAnswers[questionId],
                                imageUrl: result.url
                            };
                        } else {
                            throw new Error('Failed to upload image');
                        }
                    }
                }

                // Get teacher session to send with submission
                const { getTeacherSession } = await import('@/lib/auth');
                const teacherSession = await getTeacherSession();

                const response = await fetch('/api/submit', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        assessmentId: formData.assessment_id,
                        schoolId: studentDetails.schoolId,
                        studentFirstName: studentDetails.studentFirstName,
                        studentLastName: studentDetails.studentLastName,
                        studentName: studentDetails.studentName,
                        gender: studentDetails.gender,
                        classGrade: studentDetails.classGrade,
                        section: studentDetails.section,
                        selectedLanguage: selectedLanguage,
                        geolocation: studentDetails.geolocation || null,
                        answers: processedAnswers,
                        submittedByTeacher: teacherSession?.userId || null,
                        studentId: studentDetails.studentId || null,
                        uniqueId: studentDetails.uniqueId || null,
                        deviceInfo: {
                            deviceType,
                            osName,
                            osVersion,
                            browserName,
                            browserVersion,
                            mobileVendor,
                            mobileModel,
                            engineName,
                            userAgent: getUA
                        }
                    })
                });

                if (!response.ok) {
                    const errorData = await response.json();
                    throw new Error(errorData.error || 'Submission failed');
                }

                const result = await response.json();

                // MIRROR TO LOCAL CACHE FOR OFFLINE GRADING if teacher is logged in
                // teacherSession is already fetched above for the submission

                if (teacherSession) {
                    const { db } = await import('@/lib/db');

                    // SUBJECTIVE types: all question types that require human grading
                    const SUBJECTIVE_TYPES = ['short_answer', 'long_answer', 'image_upload', 'fill_blank', 'range', 'ranking'];

                    // Collect all subjective answers from formData
                    const subjectiveAnswers: any[] = [];
                    for (const section of formData.sections) {
                        for (const q of section.questions) {
                            if (SUBJECTIVE_TYPES.includes(q.question_type)) {
                                const answer = answers[q.question_id];
                                // Only require grading if an answer was actually provided
                                const hasProvidedAnswer = answer && (
                                    (answer.text && answer.text.trim().length > 0) ||
                                    (answer.selectedOptions && answer.selectedOptions.length > 0) ||
                                    (answer.rankingOrder && answer.rankingOrder.length > 0) ||
                                    answer.file || 
                                    processedAnswers[q.question_id]?.imageUrl ||
                                    processedAnswers[q.question_id]?.localImageId !== undefined
                                );

                                if (hasProvidedAnswer) {
                                    subjectiveAnswers.push({
                                        answerId: result.answerIds[q.question_id] || 0,
                                        questionId: q.question_id,
                                        answerText: answer.text || null,
                                        answerImageUrl: processedAnswers[q.question_id]?.imageUrl || null,
                                        marksAwarded: null,
                                        questionText: q.question_text,
                                        questionType: q.question_type,
                                        maxMarks: q.marks
                                    });
                                }
                            }
                        }
                    }

                    if (subjectiveAnswers.length > 0) {
                        await db.syncedSubmissions.put({
                            submissionId: result.submissionId,
                            studentId: studentDetails.studentId || null,
                            uniqueId: studentDetails.uniqueId || null,
                            studentFirstName: studentDetails.studentFirstName,
                            studentLastName: studentDetails.studentLastName,
                            classGrade: studentDetails.classGrade,
                            section: studentDetails.section,
                            submittedAt: new Date(),
                            status: 'pending',
                            marksObtained: null,
                            totalMarks: formData.total_marks || null,
                            assessmentId: formData.assessment_id,
                            assessmentTitle: formData.title,
                            submittedByTeacher: teacherSession.userId,
                            schoolName: studentDetails.schoolName,
                            subjectiveAnswers,
                            cachedAt: new Date()
                        });
                    }
                }

                onComplete(result.submissionId);

            } else {
                // OFFLINE: Store locally in IndexedDB
                // Get teacher session for offline submission too
                const { getTeacherSession } = await import('@/lib/auth');
                const teacherSession = await getTeacherSession();

                // Atomic transaction for submission + images
                const { saveSubmissionWithImages } = await import('@/lib/db');

                const imagesToSave = Object.entries(answers)
                    .filter(([_, answer]) => answer.file)
                    .map(([questionIdStr, answer]) => ({
                        questionId: parseInt(questionIdStr, 10),
                        file: answer.file!
                    }));

                // Determine if this assessment has subjective questions THAT WERE ACTUALLY ANSWERED
                const SUBJECTIVE_TYPES = ['short_answer', 'long_answer', 'image_upload', 'fill_blank', 'range', 'ranking'];
                let hasSubjectiveQuestions = false;
                
                for (const section of formData.sections) {
                    for (const q of section.questions) {
                        if (SUBJECTIVE_TYPES.includes(q.question_type)) {
                            const answer = answers[q.question_id];
                            const hasProvidedAnswer = answer && (
                                (answer.text && answer.text.trim().length > 0) ||
                                (answer.selectedOptions && answer.selectedOptions.length > 0) ||
                                (answer.rankingOrder && answer.rankingOrder.length > 0) ||
                                answer.file || 
                                processedAnswers[q.question_id]?.imageUrl ||
                                processedAnswers[q.question_id]?.localImageId !== undefined
                            );
                            if (hasProvidedAnswer) {
                                hasSubjectiveQuestions = true;
                                break;
                            }
                        }
                    }
                    if (hasSubjectiveQuestions) break;
                }

                const localId = await saveSubmissionWithImages({
                    formId: formData.assessment_id,
                    formVersion: new Date().toISOString(),
                    schoolId: studentDetails.schoolId,
                    schoolName: studentDetails.schoolName,
                    assessmentTitle: formData.title,
                    studentFirstName: studentDetails.studentFirstName,
                    studentLastName: studentDetails.studentLastName,
                    selectedLanguage: selectedLanguage,
                    totalMarks: formData.total_marks,
                    geolocation: studentDetails.geolocation || null,
                    gender: studentDetails.gender,
                    classGrade: studentDetails.classGrade,
                    section: studentDetails.section,
                    answers: processedAnswers,
                    status: 'pending',
                    submittedByTeacher: teacherSession?.userId,
                    studentId: studentDetails.studentId || null,
                    uniqueId: studentDetails.uniqueId || null,
                    hasSubjectiveQuestions,
                    deviceInfo: {
                        deviceType,
                        osName,
                        osVersion,
                        browserName,
                        browserVersion,
                        mobileVendor,
                        mobileModel,
                        engineName,
                        userAgent: getUA
                    }
                }, imagesToSave);

                // Don't trigger sync immediately after offline submission
                // Sync will happen automatically when device comes back online via 'online' event listener
                onComplete(`offline-${localId}`);
            }

        } catch (err) {
            console.error('Submission error:', err);
            setError(err instanceof Error ? err.message : 'Submission failed');
        } finally {
            setIsSubmitting(false);
        }
    };

    // Count questions answered in a section
    const getProgressForSection = (section: FormSection): { answered: number; total: number } => {
        let answered = 0;
        let total = section.questions.length;

        for (const question of section.questions) {
            const answer = answers[question.question_id];
            if (answer && (
                answer.text ||
                answer.selectedOptions?.length ||
                answer.rankingOrder?.length ||
                answer.file
            )) {
                answered++;
            }
        }

        return { answered, total };
    };

    // Render Step 1: Student Details
    if (step === 'student-details') {
        return (
            <div className="form-wrapper">
                <FormHeader
                    formData={formData}
                    selectedLanguage={selectedLanguage}
                    availableLanguages={availableLanguages}
                    onLanguageChange={onLanguageChange}
                    isCached={isCached}
                    onSaveForOffline={handleSaveForOffline}
                />
                <StudentDetailsForm
                    assessmentGrade={formData.class_grade}
                    assessmentId={formData.assessment_id}
                    onSubmit={handleStudentDetailsSubmit}
                />
            </div>
        );
    }

    // Render Section Pages
    if (step === 'sections' && studentDetails && currentSection) {
        let questionNumber = 0;
        for (let i = 0; i < currentSectionIndex; i++) {
            questionNumber += formData.sections[i].questions.length;
        }

        const progress = getProgressForSection(currentSection);

        return (
            <div className="form-wrapper">
                {/* Progress Bar & Language Switcher */}
                <div className="form-progress" style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <div className="progress-bar" style={{ flex: 1, minWidth: '140px' }}>
                        <div
                            className="progress-fill"
                            style={{ width: `${((currentSectionIndex + 1) / totalSections) * 100}%` }}
                        />
                    </div>
                    <span className="progress-text">
                        Section {currentSectionIndex + 1} of {totalSections}
                    </span>
                    <LanguageSelector
                        selectedLanguage={selectedLanguage}
                        availableLanguages={availableLanguages}
                        onLanguageChange={onLanguageChange}
                    />
                </div>

                {/* Section Header */}
                {(() => {
                    const secTitleDir = detectScriptDirection(currentSection.section_title);
                    const secInstrDir = detectScriptDirection(currentSection.section_instructions);
                    return (
                        <>
                            <div className="section-header" dir={secTitleDir}>
                                <h2 className="section-title" dir={secTitleDir}>{currentSection.section_title}</h2>
                                <span className="section-progress">
                                    {progress.answered}/{progress.total} answered
                                </span>
                            </div>

                            {currentSection.section_instructions && (
                                <div className="section-instructions" dir={secInstrDir}>
                                    <p style={{ whiteSpace: 'pre-wrap' }} dir={secInstrDir}>{currentSection.section_instructions}</p>
                                </div>
                            )}
                        </>
                    );
                })()}

                {/* Section Error Banner */}
                {error && (
                    <div className="error-message section-error" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span className="material-symbols-rounded" style={{ color: 'var(--color-error)' }}>warning</span>
                        <span>{error}</span>
                    </div>
                )}

                {/* Questions */}
                <div className="questions-container">
                    {currentSection.questions.map((question) => {
                        questionNumber++;
                        return (
                            <div key={question.question_id} className="question-wrapper">
                                <QuestionInput
                                    question={question}
                                    questionNumber={questionNumber}
                                    value={answers[question.question_id] || {}}
                                    onChange={(value) => handleAnswerChange(question.question_id, value)}
                                />
                            </div>
                        );
                    })}
                </div>

                {/* Navigation */}
                <div className="section-navigation" style={{ display: 'flex', gap: '12px', marginTop: '32px' }}>
                    <button onClick={handlePrevSection} className="nav-button secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flex: 1, minHeight: '48px' }}>
                        <span className="material-symbols-rounded">arrow_back</span>
                        Previous
                    </button>
                    <button onClick={handleNextSection} className="nav-button primary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flex: 1, minHeight: '48px' }}>
                        {currentSectionIndex < totalSections - 1 ? (
                            <>
                                Next
                                <span className="material-symbols-rounded">arrow_forward</span>
                            </>
                        ) : (
                            <>
                                Review & Submit
                                <span className="material-symbols-rounded">arrow_forward</span>
                            </>
                        )}
                    </button>
                </div>
            </div>
        );
    }

    // Render Confirmation Page
    if (step === 'confirm' && studentDetails) {
        const totalQuestions = formData.sections.reduce((sum, s) => sum + s.questions.length, 0);
        const totalAnswered = formData.sections.reduce((sum, s) => sum + getProgressForSection(s).answered, 0);

        const isDropout = String(studentDetails.classGrade).toLowerCase().trim() === 'dropout' || String(studentDetails.classGrade).toLowerCase().trim() === 'd';
        const isAlumni = String(studentDetails.classGrade).toLowerCase().trim() === 'alumni' || String(studentDetails.classGrade).toLowerCase().trim() === 'a';
        const isAlreadySubmitted = !!studentDetails.hasSubmitted;
        const isBlocked = isDropout || isAlumni || isAlreadySubmitted;
        const isMismatch = formData.class_grade !== undefined && !isBlocked && String(studentDetails.classGrade).trim() !== String(formData.class_grade).trim();
        let studentGradeText = `Class ${studentDetails.classGrade}`;
        if (isDropout) studentGradeText = "Dropout";
        if (isAlumni) studentGradeText = "Alumni";

        return (
            <div className="form-wrapper">
                <div className="confirm-container">
                    <div className="confirm-icon" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <span className="material-symbols-rounded" style={{ fontSize: '48px', color: isBlocked ? 'var(--color-error)' : 'var(--color-primary)' }}>
                            {isBlocked ? 'block' : 'assignment'}
                        </span>
                    </div>
                    <h2 className="confirm-title">{isBlocked ? 'Submission Blocked' : 'Ready to Submit?'}</h2>

                    {isAlreadySubmitted && (
                        <div className="error-message" style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px', borderRadius: 'var(--radius-md)', fontSize: '14px', background: '#fee2e2', border: '1.5px solid #fca5a5', color: 'var(--color-error)', margin: '16px 0', textAlign: 'left' }}>
                            <span className="material-symbols-rounded" style={{ color: 'var(--color-error)' }}>block</span>
                            <span><strong>Submission Blocked:</strong> You have already submitted this assessment. Duplicates are not allowed.</span>
                        </div>
                    )}

                    {!isAlreadySubmitted && (isDropout || isAlumni) && (
                        <div className="error-message" style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px', borderRadius: 'var(--radius-md)', fontSize: '14px', background: '#fee2e2', border: '1.5px solid #fca5a5', color: 'var(--color-error)', margin: '16px 0', textAlign: 'left' }}>
                            <span className="material-symbols-rounded" style={{ color: 'var(--color-error)' }}>block</span>
                            <span><strong>Submission Blocked:</strong> Students marked as Dropout or Alumni are not allowed to submit assessments.</span>
                        </div>
                    )}

                    {isMismatch && (
                        <div className="warning-message" style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px', borderRadius: 'var(--radius-md)', fontSize: '14px', background: '#fef3c7', border: '1.5px solid #fcd34d', color: '#92400e', margin: '16px 0', textAlign: 'left' }}>
                            <span className="material-symbols-rounded" style={{ color: '#d97706' }}>warning</span>
                            <span><strong>Grade Mismatch:</strong> Your grade ({studentGradeText}) is different from this assessment's grade (Class {formData.class_grade}).</span>
                        </div>
                    )}

                    <div className="confirm-summary">
                        <div className="summary-row">
                            <span>Assessment:</span>
                            <strong>{formData.title}</strong>
                        </div>
                        <div className="summary-row">
                            <span>Student:</span>
                            <strong>{studentDetails.studentName}</strong>
                        </div>
                        <div className="summary-row">
                            <span>School:</span>
                            <strong>{studentDetails.schoolName}</strong>
                        </div>
                        <div className="summary-row">
                            <span>Class:</span>
                            <strong>{studentGradeText} ({studentDetails.section})</strong>
                        </div>
                        <div className="summary-row">
                            <span>Questions Answered:</span>
                            <strong>{totalAnswered} / {totalQuestions}</strong>
                        </div>
                    </div>

                    {error && (
                        <div className="error-message">{error}</div>
                    )}

                    <p className="confirm-warning">
                        {isAlreadySubmitted 
                            ? "You have already completed this assessment."
                            : isBlocked 
                                ? "You are not permitted to submit this assessment."
                                : "Are you sure you want to submit? You cannot change your answers after submission."
                        }
                    </p>

                    <div className="confirm-actions">
                        <button
                            onClick={handleBackFromConfirm}
                            className="nav-button secondary"
                            disabled={isSubmitting}
                            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', minHeight: '48px' }}
                        >
                            <span className="material-symbols-rounded">arrow_back</span>
                            No, Go Back
                        </button>
                        <button
                            onClick={handleSubmit}
                            className="nav-button primary submit-final"
                            disabled={isSubmitting || isBlocked}
                            style={{ 
                                display: 'inline-flex', 
                                alignItems: 'center', 
                                justifyContent: 'center', 
                                gap: '8px', 
                                minHeight: '48px',
                                opacity: isBlocked ? 0.5 : 1,
                                cursor: isBlocked ? 'not-allowed' : 'pointer',
                                background: isBlocked ? 'var(--color-border)' : 'var(--color-primary)',
                                color: isBlocked ? 'var(--color-text-secondary)' : 'white'
                            }}
                        >
                            {isSubmitting ? (
                                <>
                                    <span className="button-spinner" />
                                    Submitting...
                                </>
                            ) : (
                                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
                                    {isBlocked ? (
                                        <>
                                            <span className="material-symbols-rounded">block</span>
                                            Blocked
                                        </>
                                    ) : (
                                        <>
                                            <span className="material-symbols-rounded">check_circle</span>
                                            Yes, Submit
                                        </>
                                    )}
                                </span>
                            )}
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    return null;
}

// Reusable Language Badge / Switcher
function LanguageSelector({
    selectedLanguage,
    availableLanguages,
    onLanguageChange
}: {
    selectedLanguage: string;
    availableLanguages: string[];
    onLanguageChange?: (language: string) => void;
}) {
    if (!selectedLanguage) return null;

    if (availableLanguages.length > 1 && onLanguageChange) {
        return (
            <label
                style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '3px 10px',
                    background: 'var(--color-primary, #667eea)',
                    color: 'white',
                    borderRadius: '12px',
                    fontSize: '12px',
                    fontWeight: 600,
                    letterSpacing: '0.02em',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    cursor: 'pointer'
                }}
                title="Switch assessment language"
            >
                <span className="material-symbols-rounded" style={{ fontSize: '14px' }}>language</span>
                <select
                    aria-label="Assessment language"
                    value={selectedLanguage}
                    onChange={(e) => onLanguageChange(e.target.value)}
                    style={{
                        background: 'transparent',
                        color: 'white',
                        border: 'none',
                        outline: 'none',
                        fontSize: '12px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        paddingRight: '2px'
                    }}
                >
                    {availableLanguages.map((lang) => (
                        <option key={lang} value={lang} style={{ color: '#111827', background: 'white' }}>
                            {lang}
                        </option>
                    ))}
                </select>
            </label>
        );
    }

    return (
        <span style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '3px 10px',
            background: 'var(--color-primary, #667eea)',
            color: 'white',
            borderRadius: '12px',
            fontSize: '12px',
            fontWeight: 600,
            letterSpacing: '0.02em',
            whiteSpace: 'nowrap',
            flexShrink: 0
        }}>
            <span className="material-symbols-rounded" style={{ fontSize: '14px' }}>language</span>
            {selectedLanguage}
        </span>
    );
}

// Form Header Component
function FormHeader({
    formData,
    selectedLanguage,
    availableLanguages,
    onLanguageChange,
    isCached,
    onSaveForOffline
}: {
    formData: FormData;
    selectedLanguage: string;
    availableLanguages: string[];
    onLanguageChange?: (language: string) => void;
    isCached: boolean;
    onSaveForOffline: () => void;
}) {
    const [justSaved, setJustSaved] = useState(false);

    const handleSave = () => {
        onSaveForOffline();
        setJustSaved(true);
    };

    return (
        <div className="form-header-bar">
            <div className="form-header-content">
                <Link href="/" className="back-to-home" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <span className="material-symbols-rounded" style={{ fontSize: '18px' }}>arrow_back</span>
                    Back to Dashboard
                </Link>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <h1 className="form-title" dir="auto">{formData.title}</h1>
                    <LanguageSelector
                        selectedLanguage={selectedLanguage}
                        availableLanguages={availableLanguages}
                        onLanguageChange={onLanguageChange}
                    />
                </div>
                {formData.description && (
                    <p className="form-description" dir="auto">{formData.description}</p>
                )}
            </div>
            <div className="form-header-actions">
                {justSaved ? (
                    <span className="cached-badge" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <span className="material-symbols-rounded" style={{ fontSize: '16px' }}>check_circle</span>
                        Saved Offline
                    </span>
                ) : (
                    <button onClick={handleSave} className="save-offline-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        <span className="material-symbols-rounded" style={{ fontSize: '16px' }}>save</span>
                        {isCached ? 'Update Offline' : 'Save Offline'}
                    </button>
                )}
            </div>
        </div>

    );
}
